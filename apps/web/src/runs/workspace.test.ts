import { describe, expect, it, vi } from 'vitest';
import { MAX_PANELS } from '../workspace/layout';
import {
  createWorkspaceStore,
  onPanelReveal,
  runWorkspace,
  useWorkspace,
  workspaceForPath,
} from '../workspace/store';
import { openRunPanel, RUN_PANEL_KINDS, seedRunPanels } from './workspace';

const panels = (store: ReturnType<typeof createWorkspaceStore>) => store.getState().layout.panels;

describe('run workspace', () => {
  it('belongs to a run screen only, apart from the synced Skill Mode layout', () => {
    expect(workspaceForPath('/runs/run-1')).toBe(runWorkspace);
    expect(workspaceForPath('/runs/run-1/')).toBe(runWorkspace);
    expect(workspaceForPath('/runs')).toBeNull();
    expect(runWorkspace).not.toBe(useWorkspace);
  });

  it('seeds one panel per run kind, each pointing at the run, with the workspace open', () => {
    const store = createWorkspaceStore();
    seedRunPanels(store, 'run-1');
    expect(panels(store).map((panel) => panel.kind)).toEqual([...RUN_PANEL_KINDS]);
    expect(panels(store).every((panel) => panel.target.runId === 'run-1')).toBe(true);
    expect(store.getState().layout).toMatchObject({
      mode: 'split',
      workspaceCollapsed: false,
      activePanelId: 'live-browser',
    });
  });

  it('keeps what the user did for the same run and replaces everything for another run', () => {
    const store = createWorkspaceStore();
    seedRunPanels(store, 'run-1');
    store.getState().closePanel('api-inspector');
    store.getState().setActivePanel('test-matrix');
    seedRunPanels(store, 'run-1');
    expect(panels(store)).toHaveLength(RUN_PANEL_KINDS.length - 1);
    expect(store.getState().layout.activePanelId).toBe('test-matrix');

    seedRunPanels(store, 'run-2');
    expect(panels(store)).toHaveLength(RUN_PANEL_KINDS.length);
    // Isolation: nothing of run-1 is left beside run-2.
    expect(panels(store).some((panel) => panel.target.runId === 'run-1')).toBe(false);
  });

  it('opens a panel on a target by retargeting the one tab of that kind', () => {
    const store = createWorkspaceStore();
    seedRunPanels(store, 'run-1');
    const revealed = vi.fn();
    const stop = onPanelReveal(revealed);

    const id = openRunPanel(store, 'test_matrix', { runId: 'run-1', caseId: 'case-2' });
    expect(id).toBe('test-matrix');
    expect(panels(store)).toHaveLength(RUN_PANEL_KINDS.length);
    expect(panels(store).find((panel) => panel.id === id)?.target).toEqual({
      runId: 'run-1',
      caseId: 'case-2',
    });
    expect(store.getState().layout.activePanelId).toBe('test-matrix');
    expect(revealed).toHaveBeenCalledWith(store);

    // Same target again: only focus.
    store.getState().setActivePanel('live-browser');
    store.getState().setWorkspaceOpen(false);
    openRunPanel(store, 'test_matrix', { runId: 'run-1', caseId: 'case-2' });
    expect(store.getState().layout).toMatchObject({ mode: 'split', activePanelId: 'test-matrix' });
    stop();
  });

  it('adds a kind that is not open (a question), and reports the panel limit', () => {
    const store = createWorkspaceStore();
    seedRunPanels(store, 'run-1');
    expect(openRunPanel(store, 'user_input_request', { questionId: 'q-1' })).toBe(
      'user-input-request',
    );
    expect(panels(store).at(-1)).toMatchObject({
      kind: 'user_input_request',
      target: { questionId: 'q-1' },
    });
    store.getState().closePanel('evidence-viewer');
    while (panels(store).length < MAX_PANELS) store.getState().addPanel('agent_activity');
    expect(openRunPanel(store, 'evidence_viewer', { runId: 'run-1' })).toBeNull();
  });
});
