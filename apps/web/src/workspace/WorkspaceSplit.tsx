import { DEFAULT_WORKSPACE_LAYOUT } from '@studio/contracts';
import { PanelRightOpen } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useGroupRef } from 'react-resizable-panels';
import { useStore } from 'zustand';
import { IconButton, SplitGroup, SplitHandle, SplitPane } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { MEDIA_LG, useEscapeKey, useMediaQuery } from '../lib/hooks';
import { useFollowController } from './followController';
import { CHAT_MIN_PX, CHAT_SIZE_MAX, clampChatSize, WORKSPACE_MIN_PX } from './layout';
import { useWorkspace, type WorkspaceStoreApi } from './store';
import { TimelineDock } from './TimelineDock';
// Loaded with the shell, not lazily: the workspace must have its header and close control in
// the very frame it covers the page. Only the panel bodies are separate chunks (registry.ts).
import Workspace from './Workspace';

/** Below 1024px one thing is on screen at a time: the page, the main panel or the timeline. */
export type NarrowView = 'chat' | 'panel' | 'timeline';
export const NARROW_VIEWS = ['chat', 'panel', 'timeline'] as const satisfies readonly NarrowView[];

export interface WorkspaceSplitProps {
  /** Layout store of the current page, or null on pages without a workspace. */
  store: WorkspaceStoreApi | null;
  /** Below 1024px: what is on screen (session state owned by the shell). */
  view: NarrowView;
  onViewChange(view: NarrowView): void;
  /** Goes back to the page and returns focus to the control that opened the workspace. */
  onCloseLayer(): void;
  /**
   * K-451: the workspace button (⌘J) while the workspace is a layer (below 1024px). It is drawn
   * in the view row above the page, outside what the layer makes inert, so it stays reachable
   * and takes the focus back when the layer closes. Null on wide screens (the page draws it
   * beside its heading) and on pages without a workspace.
   */
  toggle?: ReactNode;
  children: ReactNode;
}

/** The view selector of a narrow screen: plain toggle buttons, one of them pressed. */
function ViewSelector({
  view,
  views,
  onViewChange,
  panelNews,
  ref,
}: {
  view: NarrowView;
  views: readonly NarrowView[];
  onViewChange(view: NarrowView): void;
  /** #441: following changed the panel while it was not on screen (the reason, maybe empty). */
  panelNews: string | null;
  ref: React.Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={ref}
      role="group"
      aria-label={t('layout.viewSelector')}
      data-testid="view-selector"
      className="flex min-w-0 flex-1 items-stretch gap-1"
    >
      {views.map((item) => (
        <button
          key={item}
          type="button"
          aria-pressed={view === item}
          onClick={() => onViewChange(item)}
          data-testid={`view-${item}`}
          className={cx(
            'h-8 min-w-0 flex-1 truncate rounded-sm border border-transparent px-2 text-sm text-fg-secondary transition-colors motion-fast pointer-coarse:h-10',
            'hover:bg-hover hover:text-fg aria-pressed:border-line aria-pressed:bg-raised aria-pressed:font-medium aria-pressed:text-fg',
          )}
        >
          {t(`layout.view.${item}`)}
          {item === 'panel' && panelNews !== null ? (
            <>
              <span
                aria-hidden="true"
                data-testid="view-panel-news"
                className="ml-1.5 inline-block size-2 rounded-full bg-ai align-middle"
              />
              <span className="sr-only">
                {panelNews === ''
                  ? t('layout.panelNews')
                  : t('layout.panelNewsReason', { reason: panelNews })}
              </span>
            </>
          ) : null}
        </button>
      ))}
    </div>
  );
}

/**
 * Lays out the primary column (`children`) and the workspace according to the layout store.
 *
 *   >= 1024px  chat | divider | workspace (main panel over the collapsible timeline),
 *              resizable; a collapsed workspace becomes a rail
 *   <  1024px  one view at a time, full width: the page, the main panel or the timeline.
 *              Skill Mode shows a view selector; other pages open the panel from the top bar.
 *
 * The primary column never remounts when the workspace opens or closes.
 */
export function WorkspaceSplit({
  store,
  view,
  onViewChange,
  onCloseLayer,
  toggle = null,
  children,
}: WorkspaceSplitProps) {
  const isWide = useMediaQuery(MEDIA_LG);
  // Hooks need a store even on pages without a workspace; `enabled` discards what it says.
  const active = store ?? useWorkspace;
  const enabled = store !== null;
  const mode = useStore(active, (state) => state.layout.mode);
  const collapsed = useStore(active, (state) => state.layout.workspaceCollapsed);
  const chatSize = useStore(active, (state) => state.layout.chatSize);
  const panelCount = useStore(active, (state) => state.layout.panels.length);
  const fullscreen = useStore(active, (state) => state.layout.fullscreenPanelId !== null);
  const scope = useStore(active, (state) => state.scope);
  const container = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const selectorRef = useRef<HTMLDivElement>(null);
  // Following and the view selector belong to the Skill Mode workspace.
  const product = store === useWorkspace;
  const announcement = useFollowController(active, product);
  const selector = product && !isWide;
  // The timeline is a conversation's; without one there are two views.
  const shown: NarrowView = view === 'timeline' && (!product || scope === null) ? 'chat' : view;
  // #441: what following last brought to the panel; a change the user has not seen (the panel
  // view is not on screen) puts a dot on the "Panel" button, cleared when it is opened.
  const brought = useStore(active, (state) => state.follow.shown);
  const broughtKey = brought?.key ?? null;
  const [seenKey, setSeenKey] = useState(broughtKey);
  if ((shown === 'panel' || !selector) && seenKey !== broughtKey) setSeenKey(broughtKey);
  const panelNews =
    selector && shown !== 'panel' && broughtKey !== null && broughtKey !== seenKey
      ? (brought?.reason ?? '')
      : null;
  const groupRef = useGroupRef();
  /** Last size reported by the user dragging, to tell it apart from external changes. */
  const userSize = useRef<number | null>(null);

  const split = enabled && isWide && mode === 'split' && !collapsed;
  const layerVisible = enabled && !isWide && shown !== 'chat';

  // Store -> panels: applies sizes that did not come from dragging (server value, reset).
  useEffect(() => {
    if (!split) return;
    if (userSize.current !== null && Math.abs(userSize.current - chatSize) < 0.01) return;
    const current = groupRef.current?.getLayout();
    if (!current || current.workspace === undefined) return;
    if (Math.abs((current.chat ?? 0) - chatSize) > 0.5) {
      groupRef.current?.setLayout({ chat: chatSize, workspace: 100 - chatSize });
    }
  }, [split, chatSize, groupRef]);

  // The layer covers the page: focus moves into it before the first paint, and Esc closes it
  // again (a fullscreen panel handles its own Esc first).
  useLayoutEffect(() => {
    if (!layerVisible) return;
    // Chosen with the view selector: focus stays on the selector, the view is the next stop.
    if (selectorRef.current?.contains(document.activeElement)) return;
    layer.current?.focus({ preventScroll: true });
  }, [layerVisible, shown]);
  useEscapeKey(onCloseLayer, layerVisible && !fullscreen);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {selector || toggle !== null ? (
        // The view row: the workspace button, then Skill Mode's view selector. The button comes
        // first, as it did in the top bar: from the selector, Tab goes on into the layer.
        <div
          data-testid="view-row"
          className="flex shrink-0 items-center gap-1 border-b border-line bg-panel px-2 py-1"
        >
          {toggle}
          {selector ? (
            <ViewSelector
              ref={selectorRef}
              view={shown}
              views={scope === null ? NARROW_VIEWS.slice(0, 2) : NARROW_VIEWS}
              onViewChange={onViewChange}
              panelNews={panelNews}
            />
          ) : null}
        </div>
      ) : null}
      <p className="sr-only" aria-live="polite" data-testid="follow-announcement">
        {announcement}
      </p>
      <div ref={container} className="relative flex min-h-0 min-w-0 flex-1">
        {/* While the layer is open the page under it is out of reach for focus and readers. */}
        <div className="flex min-h-0 min-w-0 flex-1" inert={layerVisible}>
          <SplitGroup
            id="studio-split"
            orientation="horizontal"
            groupRef={groupRef}
            onLayoutChanged={(layout, meta) => {
              if (
                !meta.isUserInteraction ||
                layout.chat === undefined ||
                layout.workspace === undefined
              )
                return;
              const next = clampChatSize(layout.chat, container.current?.clientWidth);
              userSize.current = next;
              active.getState().setChatSize(next);
            }}
          >
            <SplitPane
              id="chat"
              data-testid="chat-pane"
              minSize={split ? CHAT_MIN_PX : 0}
              defaultSize={`${chatSize}%`}
              maxSize={split ? `${CHAT_SIZE_MAX}%` : '100%'}
            >
              {children}
            </SplitPane>
            {split ? (
              <>
                <SplitHandle
                  id="workspace-resize-handle"
                  data-testid="workspace-resize-handle"
                  aria-label={t('workspace.resizeHandle')}
                  onDoubleClick={() => {
                    userSize.current = null;
                    active
                      .getState()
                      .setChatSize(
                        DEFAULT_WORKSPACE_LAYOUT.chatSize,
                        container.current?.clientWidth,
                      );
                  }}
                />
                <SplitPane
                  id="workspace"
                  data-testid="workspace-pane"
                  minSize={WORKSPACE_MIN_PX}
                  defaultSize={`${100 - chatSize}%`}
                >
                  <Workspace store={active} />
                </SplitPane>
              </>
            ) : null}
          </SplitGroup>
        </div>

        {enabled && isWide && mode === 'split' && collapsed ? (
          <aside
            aria-label={t('workspace.label')}
            data-testid="workspace-rail"
            className="flex w-(--layout-rail-w) shrink-0 flex-col items-center gap-2 border-l border-line bg-panel py-1.5"
          >
            <IconButton
              size="sm"
              label={t('workspace.expand')}
              tooltipSide="left"
              onClick={() => active.getState().setCollapsed(false)}
              data-testid="workspace-expand"
            >
              <PanelRightOpen aria-hidden="true" />
            </IconButton>
            {panelCount > 0 ? (
              <span
                className="font-mono text-2xs text-fg-muted"
                aria-label={t('workspace.panelCount', { count: panelCount })}
              >
                {panelCount}
              </span>
            ) : null}
          </aside>
        ) : null}

        {layerVisible ? (
          <div
            ref={layer}
            tabIndex={-1}
            className="absolute inset-0 z-layer outline-none"
            data-testid="workspace-layer"
          >
            {shown === 'timeline' && scope !== null ? (
              <TimelineDock store={active} conversationId={scope} variant="view" />
            ) : (
              <Workspace store={active} onClose={onCloseLayer} timeline={false} />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
