import {
  DEFAULT_WORKSPACE_LAYOUT,
  type WorkspaceLayout,
  type WorkspacePanel,
  type WorkspacePanelKind,
} from '@studio/contracts';
import { createContext, useContext } from 'react';
import { create } from 'zustand';
import { newestConversationGraph } from '../api/graphs';
import { conversationJiraFocus } from '../api/jiraQueries';
import type { FocusSuggestion } from '../viewmodel';
import {
  followReduce,
  initialFollow,
  panelSubject,
  suggestionKey,
  type FollowAction,
  type FollowMode,
  type FollowState,
} from './follow';
import { clampChatSize, MAX_PANELS, nextPanelId, normalizeLayout } from './layout';
import {
  checkPanelTarget,
  parseLayoutDefinition,
  UNKNOWN_KIND_MAX,
  type LayoutIssue,
  type PanelSpec,
  type UnknownPanel,
} from './panelSpec';

/** `WorkspacePanel.title` limit of the contract. */
export const PANEL_TITLE_MAX = 120;

/** The collapsible activity timeline under the main panel. `size` is its height in px. */
export interface TimelineState {
  open: boolean;
  size: number;
}
export const TIMELINE_MIN_PX = 96;
export const TIMELINE_MAX_PX = 480;
export const TIMELINE_STEP_PX = 24;
export const DEFAULT_TIMELINE: TimelineState = { open: false, size: 192 };
export const clampTimelineSize = (size: number): number =>
  Number.isFinite(size)
    ? Math.round(Math.min(TIMELINE_MAX_PX, Math.max(TIMELINE_MIN_PX, size)))
    : DEFAULT_TIMELINE.size;

/**
 * Who asks for a panel. `user`: a click (a tab, a card's "open in workspace") — the panel
 * comes to the front and following stops. `auto`: something that happened by itself (a draft
 * arrived) — it only takes the screen while the workspace follows automatically, otherwise the
 * tab is added behind what the user is looking at.
 */
export interface PanelOpenOptions {
  by?: 'user' | 'auto';
}

/** Kinds with one tab that is pointed at the newest target instead of opening another tab. */
const RETARGETED_KINDS: ReadonlySet<WorkspacePanelKind> = new Set([
  'live_browser',
  'execution_timeline',
  'test_matrix',
  'api_inspector',
  'evidence_viewer',
  'failure_analysis',
  'run_summary',
  'user_input_request',
  'approval_request',
]);

export const MAX_ISSUES = 6;

/** Everything of a workspace that is stored per conversation (see `layoutScope.ts`). */
export interface ScopeDefinition {
  layout: WorkspaceLayout;
  unknownPanels?: UnknownPanel[];
  issues?: LayoutIssue[];
  mode?: Exclude<FollowMode, 'pinned'>;
  timeline?: TimelineState;
}

export interface WorkspaceStore {
  layout: WorkspaceLayout;
  /**
   * The conversation whose workspace this is; null for a workspace that belongs to none (the
   * new-conversation screen, a run screen). Following and the timeline need a conversation.
   */
  scope: string | null;
  follow: FollowState;
  timeline: TimelineState;
  /** Panels of the definition whose kind this build does not have. */
  unknownPanels: UnknownPanel[];
  /** The unknown panel whose tab is selected, if one is. */
  activeUnknownId: string | null;
  /** Panels that were not opened, to be told to the user. */
  issues: LayoutIssue[];

  /**
   * Replaces the layout with a definition from storage or the server. Panels are read one by
   * one (`parseLayoutDefinition`); a definition that is no layout at all resets to default.
   */
  hydrate(raw: unknown): void;
  /** Puts the workspace of another conversation (or of none) on screen. */
  enterScope(scope: string | null, definition: ScopeDefinition): void;
  toggleWorkspace(): void;
  setWorkspaceOpen(open: boolean): void;
  setChatSize(size: number, containerPx?: number): void;
  setCollapsed(collapsed: boolean): void;
  /** The user picked a tab: following stops (`manual`). */
  setActivePanel(id: string): void;
  toggleFullscreen(id?: string): void;
  exitFullscreen(): void;
  /**
   * Adds a panel of `kind` and focuses it. `target` names what it shows; without one the panel
   * follows what is open. Returns the id, or null when the panel limit is reached.
   */
  addPanel(
    kind: WorkspacePanelKind,
    target?: WorkspacePanel['target'],
    title?: string,
    options?: PanelOpenOptions,
  ): string | null;
  /** The typed way to ask for a panel: the kind decides which references are accepted. */
  openPanel(spec: PanelSpec, options?: PanelOpenOptions): string | null;
  /**
   * The open panel of `kind` that already shows `target` (every reference of `target` is the
   * panel's; a graph panel by `conversationId` shows that conversation's newest graph).
   */
  findPanel(kind: WorkspacePanelKind, target: WorkspacePanel['target']): WorkspacePanel | undefined;
  /** Shows an open panel: makes it the active tab and opens the workspace if it was closed. */
  focusPanel(id: string, options?: PanelOpenOptions): void;
  /** Sets the tab title of a panel (a draft was renamed); undefined restores the kind's title. */
  setPanelTitle(id: string, title: string | undefined): void;
  /**
   * Points an open panel at `target`, which names what it already shows more exactly (a Jira tab
   * on the conversation's focus becomes the tab of that read). Focus and title are left alone.
   */
  setPanelTarget(id: string, target: WorkspacePanel['target']): void;
  closePanel(id: string): void;
  closeAllPanels(): void;
  /** Tests and the run screen: back to a fresh store that belongs to no conversation. */
  reset(): void;
  /**
   * B71-02: the user reset the layout. The workspace on screen goes back to the default within
   * the scope it belongs to, so the change is stored like every other layout change.
   */
  resetLayout(): void;

  /** Pins the active panel (or releases the pin): no suggestion replaces a pinned panel. */
  setPinned(pinned: boolean): void;
  /** "Otomatiğe dön": the pin is released and the current suggestion comes at once. */
  returnToAuto(): void;
  /** The pill: brings the waiting suggestion to the front now. */
  showPending(): void;
  /** Feeds the follow machine; a suggestion it lets through is opened. */
  dispatchFollow(action: Extract<FollowAction, { type: 'suggest' | 'idle' }>): void;

  selectUnknownPanel(id: string): void;
  closeUnknownPanel(id: string): void;
  dismissIssues(): void;
  setTimelineOpen(open: boolean): void;
  setTimelineSize(size: number): void;
}

/**
 * A panel already shows what a suggestion names when every reference the suggestion gives is
 * the panel's too; the panel may carry more (e.g. the conversation of a draft opened from the
 * chat). FAZ 8 §10: the Workspace Agent names a draft by `draftId` alone, and the draft's tab
 * must not be opened a second time for it.
 */
const covers = (panel: WorkspacePanel['target'], wanted: WorkspacePanel['target']) => {
  const keys = Object.keys(wanted) as (keyof typeof wanted)[];
  return keys.length > 0 && keys.every((key) => panel[key] === wanted[key]);
};

/**
 * The newest task graph of a conversation as far as this page knows, or null. A `multi_agent` or
 * `workflow_graph` panel targeted by `conversationId` alone shows exactly that graph.
 */
export type NewestGraph = (conversationId: string) => string | null;

/** Kinds that draw one task graph; their `conversationId` target means its newest graph. */
const GRAPH_KINDS: ReadonlySet<WorkspacePanelKind> = new Set(['multi_agent', 'workflow_graph']);

/** A graph panel's target with `conversationId` alone read as the graph it shows, when known. */
function graphTarget(
  target: WorkspacePanel['target'],
  newestGraph: NewestGraph,
): WorkspacePanel['target'] {
  if (
    target.graphId !== undefined ||
    target.compositionId !== undefined ||
    target.conversationId === undefined
  )
    return target;
  const graphId = newestGraph(target.conversationId);
  if (graphId === null) return target;
  const { conversationId: _conversation, ...rest } = target;
  return { ...rest, graphId };
}

/**
 * The read a conversation's Jira panel shows (its focus) as far as this page knows, or null. A
 * `jira_viewer` panel targeted by `conversationId` alone shows exactly that read.
 */
export type JiraFocus = (conversationId: string) => { readId: string; issueKey: string } | null;

/** Resolvers of what a panel targeted by a conversation alone shows. */
interface Resolvers {
  newestGraph: NewestGraph;
  jiraFocus: JiraFocus;
}

/**
 * The Jira read a `jira_viewer` target shows, when it is known: its own `readId`, or the focus
 * read of the conversation it names alone. Null otherwise (an issue's latest read, a run's link).
 */
function jiraRead(
  target: WorkspacePanel['target'],
  jiraFocus: JiraFocus,
): { readId: string; issueKey?: string } | null {
  if (target.readId !== undefined)
    return target.issueKey === undefined
      ? { readId: target.readId }
      : { readId: target.readId, issueKey: target.issueKey };
  if (
    target.issueKey !== undefined ||
    target.runId !== undefined ||
    target.conversationId === undefined
  )
    return null;
  return jiraFocus(target.conversationId);
}

/**
 * Does a panel of `kind` already show `wanted`? Graph kinds also compare the graph shown: the
 * tab opened from the chat (`{conversationId}`) and the parallel view's (`{graphId}` of that
 * conversation's newest graph) are one tab, not two (W8, review screenshot 15). Jira panels
 * compare the read shown, whatever names it: the chat card's tab (`{readId, …}`) and the
 * requirement view's (`{conversationId}`, the focus read) on the same issue and read are one tab.
 */
function shows(
  kind: WorkspacePanelKind,
  panel: WorkspacePanel['target'],
  wanted: WorkspacePanel['target'],
  { newestGraph, jiraFocus }: Resolvers,
): boolean {
  if (covers(panel, wanted)) return true;
  if (kind === 'jira_viewer') {
    const shown = jiraRead(panel, jiraFocus);
    const asked = jiraRead(wanted, jiraFocus);
    return (
      shown !== null &&
      asked !== null &&
      shown.readId === asked.readId &&
      (shown.issueKey === undefined ||
        asked.issueKey === undefined ||
        shown.issueKey === asked.issueKey)
    );
  }
  if (!GRAPH_KINDS.has(kind)) return false;
  return covers(graphTarget(panel, newestGraph), graphTarget(wanted, newestGraph));
}

const noGraphs: NewestGraph = () => null;
const noJiraFocus: JiraFocus = () => null;

/** The mode a layout allows: `pinned` exactly while its active panel carries the pin. */
function modeFor(layout: WorkspaceLayout, mode: FollowMode): FollowMode {
  const active = layout.panels.find((panel) => panel.id === layout.activePanelId);
  if (active?.pinned === true) return 'pinned';
  return mode === 'pinned' ? 'manual' : mode;
}

const withoutPins = (panels: WorkspacePanel[]): WorkspacePanel[] =>
  panels.some((panel) => panel.pinned)
    ? panels.map((panel) => (panel.pinned ? { ...panel, pinned: false } : panel))
    : panels;

/**
 * FAZ 8 §10: the other panels of a view, behind the one brought forward. A tab already showing
 * the same thing stays as it is; a kind with one tab is pointed at the new target; otherwise a tab
 * is added while there is room. A pinned tab is never retargeted. Nothing here takes the front.
 */
function withCompanions(
  panels: WorkspacePanel[],
  companions: NonNullable<FocusSuggestion['companions']>,
  resolvers: Resolvers,
): WorkspacePanel[] {
  let out = panels;
  for (const companion of companions) {
    const checked = checkPanelTarget(companion.panel, companion.target, { strict: true });
    if (!checked.ok) continue;
    const { kind, target } = checked;
    if (out.some((panel) => panel.kind === kind && shows(kind, panel.target, target, resolvers)))
      continue;
    const single = RETARGETED_KINDS.has(kind)
      ? out.find((panel) => panel.kind === kind && !panel.pinned)
      : undefined;
    if (single !== undefined) {
      out = out.map((panel) => (panel.id === single.id ? { ...panel, target } : panel));
    } else if (
      out.length < MAX_PANELS &&
      !(RETARGETED_KINDS.has(kind) && out.some((panel) => panel.kind === kind))
    ) {
      out = [...out, { id: nextPanelId(kind, out), kind, pinned: false, target }];
    }
  }
  return out;
}

export interface WorkspaceStoreOptions {
  /** How a graph panel's `conversationId` target is read as a graph (dedupe of graph tabs). */
  newestGraph?: NewestGraph;
  /** How a Jira panel's `conversationId` target is read as a read (dedupe of Jira tabs). */
  jiraFocus?: JiraFocus;
}

export function createWorkspaceStore(
  initial: WorkspaceLayout = DEFAULT_WORKSPACE_LAYOUT,
  options: WorkspaceStoreOptions = {},
) {
  const resolvers: Resolvers = {
    newestGraph: options.newestGraph ?? noGraphs,
    jiraFocus: options.jiraFocus ?? noJiraFocus,
  };
  return create<WorkspaceStore>((set, get) => {
    /**
     * Every layout change goes through here, so the mode and the pin can never disagree.
     * `front`: a known panel takes the screen (back from an unknown panel's card).
     */
    const commit = (change: Partial<WorkspaceLayout>, follow?: FollowState, front = false) =>
      set((state) => {
        const layout = normalizeLayout({ ...state.layout, ...change });
        const base = follow ?? state.follow;
        const mode = modeFor(layout, base.mode);
        return {
          layout,
          follow: mode === base.mode ? base : { ...base, mode },
          activeUnknownId: front ? null : state.activeUnknownId,
        };
      });

    const reduce = (action: FollowAction) => followReduce(get().follow, action);
    /** A choice of the user ends following; where nothing is followed there is nothing to end. */
    const userChose = (): FollowState | undefined =>
      get().scope === null ? undefined : reduce({ type: 'select' }).state;
    const setDismissed = (value: boolean): FollowState | undefined =>
      get().scope === null ? undefined : reduce({ type: 'dismissed', value }).state;

    const report = (type: LayoutIssue['type'], kind: string) =>
      set((state) => ({
        issues: [
          ...state.issues,
          { type, kind: kind.slice(0, UNKNOWN_KIND_MAX), id: `${type}-${crypto.randomUUID()}` },
        ].slice(-MAX_ISSUES),
      }));

    /** The workspace opens for a user; by itself only while the user has not closed it. */
    const opened = (by: 'user' | 'auto'): Partial<WorkspaceLayout> =>
      by === 'user' || !get().follow.dismissed ? { mode: 'split', workspaceCollapsed: false } : {};

    /** Brings a suggestion the follow machine let through to the front. */
    function place(suggestion: FocusSuggestion, follow: FollowState): void {
      const checked = checkPanelTarget(suggestion.panel, suggestion.target, { strict: true });
      const { layout } = get();
      const refuse = (type: LayoutIssue['type']) => {
        set({ follow: { ...follow, shown: null } });
        report(type, String(suggestion.panel));
      };
      if (!checked.ok) return refuse('invalid_target');
      const { kind, target } = checked;
      const showing = layout.panels.find(
        (panel) => panel.kind === kind && shows(kind, panel.target, target, resolvers),
      );
      const reusable =
        showing ??
        (RETARGETED_KINDS.has(kind)
          ? layout.panels.find((panel) => panel.kind === kind)
          : undefined);
      if (reusable === undefined && layout.panels.length >= MAX_PANELS) return refuse('limit');
      const id = reusable?.id ?? nextPanelId(kind, layout.panels);
      const panels = withCompanions(
        reusable === undefined
          ? [...layout.panels, { id, kind, pinned: false, target }]
          : showing !== undefined
            ? layout.panels
            : layout.panels.map((panel) => (panel.id === id ? { ...panel, target } : panel)),
        suggestion.companions ?? [],
        resolvers,
      );
      commit(
        {
          panels: withoutPins(panels),
          activePanelId: id,
          fullscreenPanelId: layout.fullscreenPanelId === null ? null : id,
          ...opened('auto'),
        },
        follow,
        true,
      );
    }

    function apply(action: FollowAction): void {
      const { state, open } = reduce(action);
      if (open !== null) place(open, state);
      else if (state !== get().follow) set({ follow: state });
    }

    return {
      layout: normalizeLayout(initial),
      scope: null,
      follow: initialFollow(),
      timeline: DEFAULT_TIMELINE,
      unknownPanels: [],
      activeUnknownId: null,
      issues: [],

      hydrate: (raw) => {
        const definition = parseLayoutDefinition(raw);
        const layout = definition?.layout ?? DEFAULT_WORKSPACE_LAYOUT;
        set((state) => ({
          layout,
          unknownPanels: definition?.unknownPanels ?? [],
          activeUnknownId: null,
          issues: definition?.issues.slice(-MAX_ISSUES) ?? [],
          follow: { ...state.follow, mode: modeFor(layout, state.follow.mode) },
        }));
      },
      enterScope: (scope, definition) => {
        const layout = normalizeLayout(definition.layout);
        const { scope: previous, follow } = get();
        // The same conversation read again (the first pull, a reconnect, another tab's write):
        // what is followed, waiting or called out stays; only the mode follows the stored copy.
        // Another conversation starts following afresh.
        const kept =
          previous !== null && previous === scope
            ? {
                ...follow,
                mode: modeFor(layout, definition.mode ?? follow.mode),
                // What was brought forward is only "on screen" while the copy still has it.
                shown:
                  follow.shown !== null &&
                  layout.panels.some(
                    (panel) =>
                      suggestionKey({ panel: panel.kind, target: panel.target }) ===
                      follow.shown!.key,
                  )
                    ? follow.shown
                    : null,
              }
            : initialFollow(modeFor(layout, definition.mode ?? 'auto'));
        set({
          scope,
          layout,
          unknownPanels: definition.unknownPanels ?? [],
          activeUnknownId: null,
          issues: (definition.issues ?? []).slice(-MAX_ISSUES),
          follow: kept,
          timeline: definition.timeline
            ? { open: definition.timeline.open, size: clampTimelineSize(definition.timeline.size) }
            : DEFAULT_TIMELINE,
        });
      },
      toggleWorkspace: () => get().setWorkspaceOpen(get().layout.mode !== 'split'),
      setWorkspaceOpen: (open) =>
        commit(
          open
            ? { mode: 'split', workspaceCollapsed: false }
            : { mode: 'chat', fullscreenPanelId: null },
          setDismissed(!open),
        ),
      setChatSize: (size, containerPx) => commit({ chatSize: clampChatSize(size, containerPx) }),
      setCollapsed: (collapsed) =>
        commit(
          collapsed
            ? { workspaceCollapsed: true, fullscreenPanelId: null }
            : { workspaceCollapsed: false },
          setDismissed(collapsed),
        ),
      setActivePanel: (id) => {
        const { layout, activeUnknownId } = get();
        if (!layout.panels.some((panel) => panel.id === id)) return;
        const changes = layout.activePanelId !== id;
        if (!changes && activeUnknownId === null) return;
        commit(
          {
            panels: changes ? withoutPins(layout.panels) : layout.panels,
            activePanelId: id,
            fullscreenPanelId: layout.fullscreenPanelId === null ? null : id,
          },
          changes ? userChose() : undefined,
          true,
        );
      },
      toggleFullscreen: (id) => {
        const { layout } = get();
        if (layout.fullscreenPanelId !== null) return commit({ fullscreenPanelId: null });
        const target = id ?? layout.activePanelId;
        if (target === null || !layout.panels.some((panel) => panel.id === target)) return;
        commit(
          {
            fullscreenPanelId: target,
            activePanelId: target,
            mode: 'split',
            workspaceCollapsed: false,
          },
          undefined,
          true,
        );
      },
      exitFullscreen: () => {
        if (get().layout.fullscreenPanelId !== null) commit({ fullscreenPanelId: null });
      },
      addPanel: (kind, target = {}, title, options = {}) => {
        const { layout, scope } = get();
        if (layout.panels.length >= MAX_PANELS) return null;
        const by = options.by ?? 'user';
        const id = nextPanelId(kind, layout.panels);
        const panel: WorkspacePanel = { id, kind, pinned: false, target };
        if (title !== undefined && title !== '') panel.title = title.slice(0, PANEL_TITLE_MAX);
        // Not asked for: in a conversation the tab waits behind the one on screen, and only the
        // follow machine (`dispatchFollow`) brings it forward, by its rules (priority, busy
        // hands, a panel the user closed). A draft must not push away a question being answered.
        const background = by === 'auto' && scope !== null;
        if (background && layout.activePanelId !== null) {
          commit({ panels: [...layout.panels, panel] });
          return id;
        }
        commit(
          { panels: [...withoutPins(layout.panels), panel], activePanelId: id, ...opened(by) },
          by === 'user' ? userChose() : undefined,
          true,
        );
        return id;
      },
      openPanel: (spec, options) => {
        const checked = checkPanelTarget(spec.kind, spec.target);
        if (!checked.ok) return null;
        return get().addPanel(checked.kind, checked.target, spec.title, options);
      },
      findPanel: (kind, target) =>
        get().layout.panels.find(
          (panel) => panel.kind === kind && shows(kind, panel.target, target, resolvers),
        ),
      focusPanel: (id, options = {}) => {
        const { layout, scope } = get();
        if (!layout.panels.some((panel) => panel.id === id)) return;
        const by = options.by ?? 'user';
        // Not asked for, in a conversation: the follow machine decides what is in front.
        if (by === 'auto' && scope !== null) return;
        const changes = layout.activePanelId !== id;
        commit(
          {
            panels: changes ? withoutPins(layout.panels) : layout.panels,
            activePanelId: id,
            ...opened(by),
            fullscreenPanelId: layout.fullscreenPanelId === null ? null : id,
          },
          by === 'user' && changes ? userChose() : undefined,
          true,
        );
      },
      setPanelTarget: (id, target) => {
        const { layout } = get();
        if (!layout.panels.some((panel) => panel.id === id)) return;
        commit({
          panels: layout.panels.map((panel) => (panel.id === id ? { ...panel, target } : panel)),
        });
      },
      setPanelTitle: (id, title) => {
        const { layout } = get();
        const current = layout.panels.find((panel) => panel.id === id);
        const next =
          title === undefined || title === '' ? undefined : title.slice(0, PANEL_TITLE_MAX);
        if (!current || current.title === next) return;
        commit({
          panels: layout.panels.map((panel) => {
            if (panel.id !== id) return panel;
            const bare = { id, kind: panel.kind, pinned: panel.pinned, target: panel.target };
            return next === undefined ? bare : { ...bare, title: next };
          }),
        });
      },
      closePanel: (id) => {
        const { layout } = get();
        const index = layout.panels.findIndex((panel) => panel.id === id);
        if (index === -1) return;
        const panels = layout.panels.filter((panel) => panel.id !== id);
        const neighbour = panels[Math.min(index, panels.length - 1)]?.id ?? null;
        const closed = layout.panels[index]!;
        commit(
          {
            panels,
            activePanelId: layout.activePanelId === id ? neighbour : layout.activePanelId,
            fullscreenPanelId: layout.fullscreenPanelId === id ? null : layout.fullscreenPanelId,
          },
          // Closed by the user: following does not bring the same thing back by itself.
          get().scope === null
            ? undefined
            : reduce({ type: 'closed', subject: panelSubject(closed.kind, closed.target) }).state,
        );
      },
      closeAllPanels: () => {
        commit({ panels: [], activePanelId: null, fullscreenPanelId: null });
        set({ unknownPanels: [], activeUnknownId: null });
      },
      reset: () =>
        set({
          layout: DEFAULT_WORKSPACE_LAYOUT,
          scope: null,
          follow: initialFollow(),
          timeline: DEFAULT_TIMELINE,
          unknownPanels: [],
          activeUnknownId: null,
          issues: [],
        }),

      // One change, so the conversation's record is written once (`layoutScope.ts`).
      resetLayout: () =>
        set({
          layout: normalizeLayout(DEFAULT_WORKSPACE_LAYOUT),
          follow: initialFollow(),
          timeline: DEFAULT_TIMELINE,
          unknownPanels: [],
          activeUnknownId: null,
          issues: [],
        }),

      setPinned: (pinned) => {
        const { layout, follow } = get();
        const id = layout.activePanelId;
        const active = layout.panels.find((panel) => panel.id === id);
        if (active === undefined || active.pinned === pinned) return;
        commit(
          {
            panels: layout.panels.map((panel) => ({
              ...panel,
              pinned: panel.id === id ? pinned : false,
            })),
          },
          followReduce(follow, { type: pinned ? 'pin' : 'unpin' }).state,
          true,
        );
      },
      returnToAuto: () => {
        const { layout } = get();
        const { state, open } = reduce({ type: 'auto' });
        commit({ panels: withoutPins(layout.panels) }, state);
        if (open !== null) place(open, state);
      },
      showPending: () => apply({ type: 'show' }),
      dispatchFollow: (action) => apply(action),

      selectUnknownPanel: (id) => {
        if (!get().unknownPanels.some((panel) => panel.id === id)) return;
        commit({ panels: withoutPins(get().layout.panels) }, userChose());
        set({ activeUnknownId: id });
      },
      closeUnknownPanel: (id) =>
        set((state) => ({
          unknownPanels: state.unknownPanels.filter((panel) => panel.id !== id),
          activeUnknownId: state.activeUnknownId === id ? null : state.activeUnknownId,
        })),
      dismissIssues: () => set({ issues: [] }),
      setTimelineOpen: (open) =>
        set((state) =>
          state.timeline.open === open ? state : { timeline: { ...state.timeline, open } },
        ),
      setTimelineSize: (size) =>
        set((state) => {
          const next = clampTimelineSize(size);
          return state.timeline.size === next
            ? state
            : { timeline: { ...state.timeline, size: next } };
        }),
    };
  });
}

export type WorkspaceStoreApi = ReturnType<typeof createWorkspaceStore>;

/** The product layout: mirrored to local storage and the server by `startSync`. */
export const useWorkspace = createWorkspaceStore(DEFAULT_WORKSPACE_LAYOUT, {
  newestGraph: newestConversationGraph,
  jiraFocus: conversationJiraFocus,
});

/**
 * Layout of the development fixture page. A separate in-memory instance, so sample panels can
 * never reach the synced product preference. Absent from production builds.
 */
export const devWorkspace: WorkspaceStoreApi | null = import.meta.env.DEV
  ? createWorkspaceStore(DEFAULT_WORKSPACE_LAYOUT, {
      newestGraph: newestConversationGraph,
      jiraFocus: conversationJiraFocus,
    })
  : null;

/**
 * Layout of a run screen (`/runs/<id>`). In memory only: the page seeds it with the panels of
 * the run it shows (`runs/workspace.ts`), so it never reaches the synced Skill Mode layout.
 */
export const runWorkspace: WorkspaceStoreApi = createWorkspaceStore(DEFAULT_WORKSPACE_LAYOUT, {
  newestGraph: newestConversationGraph,
  jiraFocus: conversationJiraFocus,
});

/**
 * The store of the workspace a panel is drawn in. `Workspace` provides it, so a panel that opens
 * another panel (a selection opening a suggested skill draft) opens it next to itself; outside a
 * workspace it is the product layout.
 */
export const WorkspaceStoreContext = createContext<WorkspaceStoreApi>(useWorkspace);
export const usePanelWorkspace = (): WorkspaceStoreApi => useContext(WorkspaceStoreContext);

/*
 * "Show me this panel": the user asked for a panel (a card's "open in workspace"). On a wide
 * screen the layout itself shows it. Below 1024px the workspace is a view of its own whose
 * selection belongs to the visit, not to the stored layout, so the shell listens here and
 * switches to it.
 */
type RevealListener = (store: WorkspaceStoreApi) => void;
const revealListeners = new Set<RevealListener>();
export function onPanelReveal(listener: RevealListener): () => void {
  revealListeners.add(listener);
  return () => void revealListeners.delete(listener);
}
export function revealPanel(store: WorkspaceStoreApi): void {
  for (const listener of [...revealListeners]) listener(store);
}

/** "Take me to the conversation": the workspace points at something in it (an open question). */
const conversationListeners = new Set<() => void>();
export function onConversationReveal(listener: () => void): () => void {
  conversationListeners.add(listener);
  return () => void conversationListeners.delete(listener);
}
export function revealConversation(): void {
  for (const listener of [...conversationListeners]) listener();
}

/**
 * The workspace belongs to Skill Mode (the landing page and its conversations) and to a run
 * screen (its own store); every other page is full width and has none.
 */
export function workspaceForPath(pathname: string): WorkspaceStoreApi | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === '/' || /^\/c\/[^/]+$/.test(path)) return useWorkspace;
  if (/^\/runs\/[^/]+$/.test(path)) return runWorkspace;
  if (devWorkspace && path === '/dev/workspace') return devWorkspace;
  return null;
}
