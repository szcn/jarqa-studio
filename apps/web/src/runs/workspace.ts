import {
  DEFAULT_WORKSPACE_LAYOUT,
  type WorkspacePanel,
  type WorkspacePanelKind,
} from '@studio/contracts';
import { revealPanel, type WorkspaceStoreApi } from '../workspace/store';

/**
 * The panels of a run screen, in tab order. The screen only opens them with `target.runId`;
 * what each one shows is the panel's own business.
 */
export const RUN_PANEL_KINDS = [
  'live_browser',
  'execution_timeline',
  'test_matrix',
  'evidence_viewer',
  'api_inspector',
] as const satisfies readonly WorkspacePanelKind[];
export type RunPanelKind = (typeof RUN_PANEL_KINDS)[number];

type Target = WorkspacePanel['target'];

const sameTarget = (a: Target, b: Target) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof Target>;
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
};

/**
 * Gives the run screen its workspace: one panel of each run kind, all pointing at `runId`.
 * Coming back to the run the store already shows changes nothing, so tabs the user closed
 * stay closed; another run replaces the panels (a panel of run A must never sit beside run B).
 */
export function seedRunPanels(store: WorkspaceStoreApi, runId: string): void {
  const { layout, hydrate } = store.getState();
  const seeded =
    layout.panels.length > 0 && layout.panels.every((panel) => panel.target.runId === runId);
  if (seeded) return;
  const panels: WorkspacePanel[] = RUN_PANEL_KINDS.map((kind) => ({
    id: kind.replaceAll('_', '-'),
    kind,
    pinned: false,
    target: { runId },
  }));
  hydrate({
    ...DEFAULT_WORKSPACE_LAYOUT,
    chatSize: layout.chatSize,
    mode: 'split',
    workspaceCollapsed: false,
    panels,
    activePanelId: panels[0]!.id,
  });
}

/**
 * Shows a panel of `kind` for `target`. One tab per kind: an open panel of that kind is
 * pointed at the new target instead of opening a second one. The workspace is opened (and,
 * on a narrow screen, its layer is revealed). Returns the panel id, or null at the panel limit.
 */
export function openRunPanel(
  store: WorkspaceStoreApi,
  kind: WorkspacePanelKind,
  target: Target,
): string | null {
  const { layout, hydrate, focusPanel, addPanel } = store.getState();
  const existing =
    layout.panels.find((panel) => panel.kind === kind && sameTarget(panel.target, target)) ??
    layout.panels.find((panel) => panel.kind === kind);
  let id: string | null;
  if (existing === undefined) {
    id = addPanel(kind, target);
  } else {
    id = existing.id;
    if (sameTarget(existing.target, target)) focusPanel(id);
    else
      hydrate({
        ...layout,
        mode: 'split',
        workspaceCollapsed: false,
        activePanelId: id,
        fullscreenPanelId: layout.fullscreenPanelId === null ? null : id,
        panels: layout.panels.map((panel) => (panel.id === id ? { ...panel, target } : panel)),
      });
  }
  if (id !== null) revealPanel(store);
  return id;
}

/** For tests and for leaving a run that no longer exists. */
export function clearRunPanels(store: WorkspaceStoreApi): void {
  store.getState().reset();
}
