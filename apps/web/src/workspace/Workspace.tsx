import {
  Activity,
  CircleHelp,
  Ellipsis,
  LayoutPanelLeft,
  Maximize2,
  MessageCircleQuestion,
  Minimize2,
  PanelRightClose,
  Pin,
  PinOff,
  RefreshCw,
  TriangleAlert,
  X,
  XCircle,
} from 'lucide-react';
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  Menu,
  type MenuEntry,
  Skeleton,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  type Tone,
} from '../ds';
import { focusQuestionCard, questionCardIn } from '../chat/questionDockContext';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { useEscapeKey } from '../lib/hooks';
import { ErrorBoundary } from '../shell/ErrorBoundary';
import { openQuestionPanel } from './draftsStore';
import { pillSuggestion, suggestionKey, waitingQuestion, type FollowMode } from './follow';
import { FOLLOW_SHORTCUTS, modShift, WORKSPACE_BODY_ATTRIBUTE } from './followController';
import type { UnknownPanel } from './panelSpec';
import { panelRegistry } from './registry';
import { revealConversation, WorkspaceStoreContext, type WorkspaceStoreApi } from './store';
import { TimelineDock } from './TimelineDock';

function PanelSkeleton() {
  return (
    <div className="flex flex-col gap-3 p-6" role="status" aria-label={t('common.loading')}>
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-3 w-full max-w-sm" />
      <Skeleton className="h-3 w-full max-w-xs" />
    </div>
  );
}

/** Which edges of a horizontal scroller have more content beyond them. */
function useOverflowEdges(dependency: unknown) {
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  const measure = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const start = element.scrollLeft > 1;
    const end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
    setEdges((previous) =>
      previous.start === start && previous.end === end ? previous : { start, end },
    );
  }, []);

  useLayoutEffect(measure, [measure, dependency]);
  useEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measure]);

  return { scroller, edges, measure };
}

const MODE_TONE: Record<FollowMode, Tone> = {
  auto: 'running',
  manual: 'neutral',
  pinned: 'warning',
};

/**
 * Brings the card of an open question into view and puts the keyboard into it: that question's
 * card, never another's and never the line left in the conversation (G1). A question with no
 * card on the page (asked with no reply being written, K-451) has its form in its panel only:
 * the person pressed the button, so the panel is opened, over a pinned one as well.
 */
function goToQuestion(store: WorkspaceStoreApi, questionId: string | undefined) {
  if (questionId !== undefined && questionCardIn(document, questionId) === null) {
    openQuestionPanel(questionId, { store });
    return;
  }
  revealConversation();
  if (questionId === undefined) return;
  // A frame later: on a narrow screen the conversation has to become reachable first.
  requestAnimationFrame(() => {
    const card = questionCardIn(document, questionId);
    if (!card) return;
    card.scrollIntoView?.({ block: 'center' });
    focusQuestionCard(card);
  });
}

/**
 * The follow mode of the main panel, in words, with what is waiting: a suggestion that did not
 * take the panel ("Yeni: …") and, apart from it, a question that needs the user. Neither ever
 * replaces the panel by itself here; the buttons do.
 */
function FollowBar({ store }: { store: WorkspaceStoreApi }) {
  const follow = useStore(store, (state) => state.follow);
  const active = useStore(store, (state) =>
    state.activeUnknownId === null
      ? state.layout.panels.find((panel) => panel.id === state.layout.activePanelId)
      : undefined,
  );
  const { returnToAuto, showPending } = store.getState();
  const question = waitingQuestion(follow);
  const waiting = pillSuggestion(follow);
  // Not news when the panel on screen already shows exactly that.
  const onScreen =
    waiting !== null &&
    active !== undefined &&
    suggestionKey({ panel: active.kind, target: active.target }) === suggestionKey(waiting);
  const pill = waiting !== null && !onScreen && question === null ? waiting : null;

  return (
    <>
      {/*
        One row of a FIXED height, whatever it holds (hint, waiting pill, "back to auto"): the bar
        sits above every panel, so a bar that grew or wrapped when a step arrived or the mode
        changed moved the whole panel under the pointer, and a click on a run control (stop and
        its confirmation) could land where the button no longer was (#139). Long text is cut with
        an ellipsis and kept whole in `title`.
      */}
      <div
        role="group"
        aria-label={t('follow.modeLabel')}
        data-testid="follow-bar"
        data-mode={follow.mode}
        className="flex h-10 shrink-0 items-center gap-x-2 overflow-hidden border-b border-line-subtle bg-panel px-3 pointer-coarse:h-12"
      >
        <span className="sr-only">{t('follow.modeLabel')}:</span>
        <span className="flex shrink-0">
          <Badge tone={MODE_TONE[follow.mode]}>
            <span data-testid="follow-mode">{t(`follow.mode.${follow.mode}`)}</span>
          </Badge>
        </span>
        {pill ? (
          <span
            data-testid="follow-pill"
            data-reason={follow.pendingReason ?? undefined}
            className="flex min-w-0 items-center gap-1.5 rounded-full border border-line bg-raised py-0.5 pr-0.5 pl-2.5 text-xs text-fg"
          >
            <span className="min-w-0 truncate" title={t('follow.pending', { reason: pill.reason })}>
              {t('follow.pending', { reason: pill.reason })}
            </span>
            {follow.mode === 'pinned' ? (
              <span className="pr-2" />
            ) : (
              <Button
                size="sm"
                variant="ghost"
                onClick={showPending}
                data-testid="follow-show"
                className="h-6 shrink-0 rounded-full px-2 pointer-coarse:h-8"
              >
                {t('follow.show')}
              </Button>
            )}
          </span>
        ) : follow.mode === 'auto' && follow.shown?.reason ? (
          // #441: in auto the bar says why the panel on screen came forward.
          <span
            role="status"
            data-testid="follow-reason"
            className="min-w-0 flex-1 truncate text-xs text-fg-secondary"
            title={t('follow.autoReason', { reason: follow.shown.reason })}
          >
            {t('follow.autoReason', { reason: follow.shown.reason })}
          </span>
        ) : (
          <span
            className="min-w-0 flex-1 truncate text-xs text-fg-muted"
            title={t(`follow.hint.${follow.mode}`)}
          >
            {t(`follow.hint.${follow.mode}`)}
          </span>
        )}
        {follow.mode === 'auto' ? null : (
          <Button
            size="sm"
            icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
            onClick={returnToAuto}
            data-testid="follow-auto"
            className="ml-auto shrink-0 pointer-coarse:h-10"
          >
            {t('follow.returnToAuto')}
          </Button>
        )}
      </div>
      {question ? (
        <div
          role="status"
          data-testid="follow-question"
          className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line-subtle bg-warning-soft px-3 py-1.5 text-sm text-fg"
        >
          <MessageCircleQuestion className="size-4 shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1">{t('follow.question')}</span>
          <Button
            size="sm"
            onClick={() => goToQuestion(store, question.target.questionId)}
            data-testid="follow-question-go"
            className="pointer-coarse:h-10"
          >
            {t('follow.goToQuestion')}
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** Panels of a definition that were left out, said once; the user closes the note. */
function IssueNotice({ store }: { store: WorkspaceStoreApi }) {
  const issues = useStore(store, (state) => state.issues);
  if (issues.length === 0) return null;
  return (
    <div
      role="status"
      data-testid="workspace-issues"
      className="flex shrink-0 items-start gap-2 border-b border-line-subtle bg-warning-soft px-3 py-1.5 text-xs text-fg"
    >
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{t('workspace.issuesTitle', { count: issues.length })}</p>
        <ul className="text-fg-body">
          {issues.map((issue) => (
            <li key={issue.id} className="break-words">
              {t(`workspace.issue.${issue.type}`, { kind: issue.kind })}
            </li>
          ))}
        </ul>
      </div>
      <IconButton
        size="sm"
        label={t('workspace.issuesDismiss')}
        onClick={() => store.getState().dismissIssues()}
        data-testid="workspace-issues-dismiss"
        className="pointer-coarse:size-10"
      >
        <X aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/**
 * The safe summary of a panel whose kind this build does not have. The kind name is shown as
 * text and nothing of the panel is read, fetched or run.
 */
function UnknownPanelCard({ panel, onClose }: { panel: UnknownPanel; onClose(): void }) {
  return (
    <div className="flex h-full items-center justify-center p-6" data-testid="workspace-unknown">
      <EmptyState
        headingLevel={3}
        icon={<CircleHelp aria-hidden="true" />}
        title={t('workspace.unknownTitle')}
        description={t('workspace.unknownBody')}
        actions={<Button onClick={onClose}>{t('workspace.unknownClose')}</Button>}
      >
        <p className="text-xs text-fg-secondary">
          {t('workspace.unknownKind')}:{' '}
          <code className="font-mono break-all text-fg" data-testid="workspace-unknown-kind">
            {panel.kind}
          </code>
        </p>
      </EmptyState>
    </div>
  );
}

export interface WorkspaceProps {
  store: WorkspaceStoreApi;
  /**
   * Set when the workspace is shown as a layer over the page (narrow screens): the collapse
   * control closes the layer instead of collapsing the pane to a rail.
   */
  onClose?: () => void;
  /** False where the timeline is shown elsewhere (narrow screens: a view of its own). */
  timeline?: boolean;
  className?: string;
}

/**
 * The dynamic workspace: a tab strip of panels chosen from the closed registry, plus
 * fullscreen and collapse. With zero panels it explains itself instead of showing sample data.
 */
export default function Workspace({ store, onClose, timeline = true, className }: WorkspaceProps) {
  const layout = useStore(store, (state) => state.layout);
  const scope = useStore(store, (state) => state.scope);
  const mode = useStore(store, (state) => state.follow.mode);
  const hasPending = useStore(store, (state) => state.follow.pending !== null);
  const unknownPanels = useStore(store, (state) => state.unknownPanels);
  const activeUnknownId = useStore(store, (state) => state.activeUnknownId);
  const {
    setPinned,
    returnToAuto,
    selectUnknownPanel,
    closeUnknownPanel,
    setActivePanel,
    toggleFullscreen,
    exitFullscreen,
    setCollapsed,
    closePanel,
    closeAllPanels,
  } = store.getState();
  const fullscreen = layout.fullscreenPanelId !== null;
  const hasPanels = layout.panels.length + unknownPanels.length > 0;
  /** Following needs a conversation: only its workspace has modes, a pin and a timeline. */
  const following = scope !== null;
  const pinned = mode === 'pinned';
  const canPin = following && layout.activePanelId !== null && activeUnknownId === null;
  const selected = activeUnknownId ?? layout.activePanelId;
  const [hoveredTab, setHoveredTab] = useState<string | null>(null);
  const { scroller, edges, measure } = useOverflowEdges(
    layout.panels.length + unknownPanels.length,
  );

  useEscapeKey(exitFullscreen, fullscreen);

  // Keep the active tab (and its close button) in view when it changes or the strip resizes.
  useEffect(() => {
    const strip = scroller.current;
    if (!strip || selected === null) return;
    const id = CSS.escape(selected);
    const align = () => {
      for (const selector of [`[data-tab-id="${id}"]`, `[data-tab-close="${id}"]`]) {
        const element = strip.querySelector<HTMLElement>(selector);
        if (typeof element?.scrollIntoView === 'function') {
          element.scrollIntoView({ inline: 'nearest', block: 'nearest' });
        }
      }
      measure();
    };
    align();
    // A workspace that mounts with several panels gets its width a frame later: align again.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(align);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [selected, layout.panels.length, scroller, measure]);

  /** Closes a panel from its tab; focus goes to the tab that becomes active, not to nowhere. */
  function closeTab(id: string, unknown = false) {
    if (unknown) closeUnknownPanel(id);
    else closePanel(id);
    requestAnimationFrame(() => {
      scroller.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    });
  }

  const actions = (
    <div className="flex shrink-0 items-center gap-0.5 pr-1.5 pl-1">
      {hasPanels ? (
        <>
          {canPin ? (
            <IconButton
              size="sm"
              label={pinned ? t('follow.unpin') : t('follow.pin')}
              shortcut={modShift(FOLLOW_SHORTCUTS.pin)}
              pressed={pinned}
              onClick={() => setPinned(!pinned)}
              data-testid="workspace-pin"
              className="pointer-coarse:size-10"
            >
              {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
            </IconButton>
          ) : null}
          <IconButton
            size="sm"
            label={fullscreen ? t('workspace.exitFullscreen') : t('workspace.fullscreen')}
            shortcut={fullscreen ? 'Esc' : modShift(FOLLOW_SHORTCUTS.fullscreen)}
            pressed={fullscreen}
            onClick={() => toggleFullscreen()}
            disabled={layout.activePanelId === null}
            data-testid="workspace-fullscreen"
          >
            {fullscreen ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
          </IconButton>
          <Menu
            trigger={
              <IconButton size="sm" label={t('workspace.panelMenu')} tooltip={false}>
                <Ellipsis aria-hidden="true" />
              </IconButton>
            }
            items={[
              ...(following
                ? ([
                    {
                      id: 'auto',
                      label: t('follow.returnToAuto'),
                      icon: <RefreshCw aria-hidden="true" />,
                      shortcut: modShift(FOLLOW_SHORTCUTS.auto),
                      disabled: mode === 'auto',
                      onSelect: returnToAuto,
                    },
                    {
                      id: 'pin',
                      label: pinned ? t('follow.unpin') : t('follow.pin'),
                      icon: pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />,
                      shortcut: modShift(FOLLOW_SHORTCUTS.pin),
                      disabled: !canPin,
                      onSelect: () => setPinned(!pinned),
                    },
                    { separator: true, id: 'follow-separator' },
                  ] satisfies MenuEntry[])
                : []),
              {
                id: 'close',
                label: t('workspace.closePanel'),
                icon: <X aria-hidden="true" />,
                onSelect: () =>
                  activeUnknownId !== null
                    ? closeUnknownPanel(activeUnknownId)
                    : layout.activePanelId && closePanel(layout.activePanelId),
              },
              {
                id: 'close-all',
                label: t('workspace.closeAllPanels'),
                icon: <XCircle aria-hidden="true" />,
                onSelect: closeAllPanels,
              },
            ]}
          />
        </>
      ) : null}
      {fullscreen ? null : (
        <IconButton
          size="sm"
          label={onClose ? t('workspace.close') : t('workspace.collapse')}
          shortcut={onClose ? 'Esc' : undefined}
          onClick={() => (onClose ? onClose() : setCollapsed(true))}
          data-testid="workspace-collapse"
          className="pointer-coarse:size-10"
        >
          {onClose ? <X aria-hidden="true" /> : <PanelRightClose aria-hidden="true" />}
        </IconButton>
      )}
    </div>
  );

  return (
    <section
      aria-label={t('workspace.label')}
      data-testid="workspace"
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-panel-count={layout.panels.length}
      data-follow-mode={following ? mode : undefined}
      className={cx(
        'flex h-full min-w-0 flex-col bg-canvas',
        fullscreen && 'fixed inset-0 z-fullscreen',
        className,
      )}
    >
      {/* #100: the panels' own headings (h3) sit under the workspace heading, also with tabs. */}
      {hasPanels ? <h2 className="sr-only">{t('workspace.kicker')}</h2> : null}
      {hasPanels ? (
        <Tabs
          value={selected}
          onValueChange={(value) => {
            const id = String(value);
            if (unknownPanels.some((panel) => panel.id === id)) selectUnknownPanel(id);
            else setActivePanel(id);
          }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex h-10 shrink-0 items-stretch border-b border-line bg-panel">
            {/*
              The strip scrolls sideways and fades 24px at an edge that hides more tabs. The
              tab list is `display: contents`, so tabs and close buttons are flex items of the
              same row and `order` puts each close button right after its tab, while in the
              accessibility tree the tab list still contains nothing but tabs.
            */}
            <div
              ref={scroller}
              onScroll={measure}
              data-testid="workspace-tabstrip"
              data-fade-start={edges.start ? '' : undefined}
              data-fade-end={edges.end ? '' : undefined}
              className="edge-fade flex min-w-0 flex-1 scroll-px-6 items-stretch overflow-x-auto pl-1.5 [scrollbar-width:none]"
            >
              <TabList aria-label={t('workspace.tabsLabel')} className="contents!">
                {layout.panels.map((panel, index) => {
                  const definition = panelRegistry[panel.kind];
                  const Icon = definition.icon;
                  return (
                    <Tab
                      key={panel.id}
                      value={panel.id}
                      data-testid={`workspace-tab-${panel.id}`}
                      data-tab-id={panel.id}
                      style={{ order: index * 2 }}
                      className="pr-1"
                      onPointerEnter={() => setHoveredTab(panel.id)}
                      onPointerLeave={() => setHoveredTab(null)}
                      onKeyDown={(event) => {
                        // APG: Delete closes the focused tab.
                        if (event.key === 'Delete') closeTab(panel.id);
                      }}
                    >
                      <Icon className="size-3.5" aria-hidden="true" />
                      {panel.title ?? t(definition.titleKey)}
                      {panel.pinned ? (
                        <>
                          <Pin className="size-3 text-warning" aria-hidden="true" />
                          <span className="sr-only">({t('follow.mode.pinned')})</span>
                        </>
                      ) : null}
                    </Tab>
                  );
                })}
                {unknownPanels.map((panel, index) => (
                  <Tab
                    key={panel.id}
                    value={panel.id}
                    data-testid={`workspace-tab-${panel.id}`}
                    data-tab-id={panel.id}
                    style={{ order: (layout.panels.length + index) * 2 }}
                    className="pr-1"
                    onPointerEnter={() => setHoveredTab(panel.id)}
                    onPointerLeave={() => setHoveredTab(null)}
                    onKeyDown={(event) => {
                      if (event.key === 'Delete') closeTab(panel.id, true);
                    }}
                  >
                    <CircleHelp className="size-3.5" aria-hidden="true" />
                    {t('workspace.unknownTab')}
                  </Tab>
                ))}
              </TabList>
              {[...layout.panels, ...unknownPanels].map((panel, index) => {
                const known = index < layout.panels.length;
                const title =
                  panel.title ??
                  (known
                    ? t(panelRegistry[(panel as (typeof layout.panels)[number]).kind].titleKey)
                    : t('workspace.unknownTab'));
                const shown = panel.id === selected || panel.id === hoveredTab;
                return (
                  <button
                    key={panel.id}
                    type="button"
                    aria-label={t('workspace.closeTab', { title })}
                    data-testid={`workspace-tab-close-${panel.id}`}
                    data-tab-close={panel.id}
                    style={{ order: index * 2 + 1 }}
                    onClick={() => closeTab(panel.id, !known)}
                    onPointerEnter={() => setHoveredTab(panel.id)}
                    onPointerLeave={() => setHoveredTab(null)}
                    className={cx(
                      // 24px target (WCAG 2.5.8) around a 12px glyph; 40px for a finger.
                      'mr-1 inline-flex size-6 shrink-0 items-center justify-center self-center rounded-xs text-fg-secondary transition-[opacity,background-color,color] motion-fast',
                      'hover:bg-hover hover:text-fg focus-visible:opacity-100 pointer-coarse:size-10 pointer-coarse:opacity-100',
                      shown ? 'opacity-100' : 'opacity-0',
                    )}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
            <div className="flex shrink-0 items-center border-l border-line-subtle">{actions}</div>
          </div>
          {following ? <FollowBar store={store} /> : null}
          <IssueNotice store={store} />
          {unknownPanels.map((panel) => (
            <TabPanel key={panel.id} value={panel.id} className="flex-1 overflow-auto">
              <UnknownPanelCard panel={panel} onClose={() => closeTab(panel.id, true)} />
            </TabPanel>
          ))}
          {layout.panels.map((panel) => {
            const definition = panelRegistry[panel.kind];
            const Body = definition.component;
            return (
              <TabPanel
                key={panel.id}
                value={panel.id}
                className="flex-1 overflow-auto"
                {...{ [WORKSPACE_BODY_ATTRIBUTE]: '' }}
              >
                <ErrorBoundary
                  resetKey={panel.id}
                  fallback={(error, reset) => (
                    <div className="flex h-full items-center justify-center p-6">
                      <ErrorState
                        title={t('workspace.panelError')}
                        detail={error.message}
                        actions={<Button onClick={reset}>{t('errors.tryAgain')}</Button>}
                      />
                    </div>
                  )}
                >
                  <Suspense fallback={<PanelSkeleton />}>
                    <WorkspaceStoreContext value={store}>
                      <Body panel={panel} definition={definition} />
                    </WorkspaceStoreContext>
                  </Suspense>
                </ErrorBoundary>
              </TabPanel>
            );
          })}
        </Tabs>
      ) : (
        <>
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-line bg-panel pl-4">
            <h2 className="kicker">{t('workspace.kicker')}</h2>
            {actions}
          </div>
          {following && hasPending ? <FollowBar store={store} /> : null}
          <IssueNotice store={store} />
          <div
            className="flex flex-1 items-center justify-center overflow-auto p-6"
            data-testid="workspace-empty"
          >
            <EmptyState
              headingLevel={3}
              icon={<LayoutPanelLeft aria-hidden="true" />}
              title={t('workspace.emptyTitle')}
              description={t('workspace.emptyBody')}
              actions={
                <Button
                  icon={<Activity className="size-3.5" aria-hidden="true" />}
                  onClick={() => store.getState().addPanel('agent_activity')}
                  data-testid="workspace-open-activity"
                >
                  {t('workspace.openActivity')}
                </Button>
              }
            />
          </div>
        </>
      )}
      {following && timeline && !fullscreen ? (
        <TimelineDock store={store} conversationId={scope} />
      ) : null}
    </section>
  );
}
