import { DEFAULT_WORKSPACE_LAYOUT, WorkspaceLayout } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { t } from '../i18n';
import {
  CHAT_MIN_PX,
  clampChatSize,
  layoutOrDefault,
  MAX_PANELS,
  parseLayout,
  WORKSPACE_MIN_PX,
} from './layout';
import { panelKinds, panelRegistry } from './registry';
import { createWorkspaceStore, devWorkspace, useWorkspace, workspaceForPath } from './store';

const valid: WorkspaceLayout = {
  ...DEFAULT_WORKSPACE_LAYOUT,
  mode: 'split',
  chatSize: 55,
  activePanelId: 'b',
  panels: [
    { id: 'a', kind: 'test_plan', pinned: false, target: {} },
    { id: 'b', kind: 'live_browser', pinned: false, target: {} },
  ],
};

describe('layout validation', () => {
  it('accepts a layout that satisfies the contract', () => {
    expect(parseLayout(valid)).toEqual(valid);
    expect(parseLayout(DEFAULT_WORKSPACE_LAYOUT)).toEqual(DEFAULT_WORKSPACE_LAYOUT);
  });

  it.each([
    ['null', null],
    ['a string', 'split'],
    ['wrong version', { ...valid, version: 2 }],
    ['unknown mode', { ...valid, mode: 'grid' }],
    ['chatSize out of bounds', { ...valid, chatSize: 95 }],
    ['unknown panel kind', { ...valid, panels: [{ id: 'x', kind: 'html_widget' }] }],
    ['missing fields', { version: 1, mode: 'split' }],
    [
      'too many panels',
      {
        ...valid,
        panels: Array.from({ length: 13 }, (_, i) => ({ id: `p${i}`, kind: 'test_plan' })),
      },
    ],
  ])('falls back to the default layout for %s', (_name, raw) => {
    expect(parseLayout(raw)).toBeUndefined();
    expect(layoutOrDefault(raw)).toEqual(DEFAULT_WORKSPACE_LAYOUT);
  });

  it('repairs stale active / fullscreen references and duplicate ids', () => {
    const repaired = parseLayout({
      ...valid,
      activePanelId: 'gone',
      fullscreenPanelId: 'gone',
      panels: [...valid.panels, { id: 'a', kind: 'run_summary' }],
    });
    expect(repaired?.panels.map((panel) => panel.id)).toEqual(['a', 'b']);
    expect(repaired?.activePanelId).toBe('a');
    expect(repaired?.fullscreenPanelId).toBeNull();
  });

  it('migrates the old panel shape: the free-form props bag is dropped, target is added', () => {
    const migrated = parseLayout({
      ...valid,
      panels: [
        { id: 'a', kind: 'test_plan', pinned: true, props: { html: '<b>x</b>' } },
        { id: 'b', kind: 'live_browser', pinned: true, props: {} },
      ],
    });
    // A pin holds the panel on screen, so only the active panel (`b`) keeps one.
    expect(migrated?.panels).toEqual([
      { id: 'a', kind: 'test_plan', pinned: false, target: {} },
      { id: 'b', kind: 'live_browser', pinned: true, target: {} },
    ]);
    // What the store hands to the server must satisfy the strict contract.
    expect(WorkspaceLayout.safeParse(migrated).success).toBe(true);
  });

  it('discards a stored layout whose panel target carries anything but ids', () => {
    const raw = {
      ...valid,
      panels: [{ id: 'a', kind: 'test_plan', target: { html: '<b>x</b>' } }],
      activePanelId: 'a',
    };
    expect(parseLayout(raw)).toBeUndefined();
    expect(layoutOrDefault(raw)).toEqual(DEFAULT_WORKSPACE_LAYOUT);
  });

  it('applies contract defaults to panels read from storage', () => {
    const parsed = parseLayout({
      ...valid,
      panels: [{ id: 'a', kind: 'test_plan' }],
      activePanelId: 'a',
    });
    expect(parsed?.panels[0]).toEqual({ id: 'a', kind: 'test_plan', pinned: false, target: {} });
  });
});

describe('clampChatSize', () => {
  it('clamps to the contract bounds', () => {
    expect(clampChatSize(5)).toBe(20);
    expect(clampChatSize(99)).toBe(80);
    expect(clampChatSize(42.126)).toBe(42.13);
    expect(clampChatSize(Number.NaN)).toBe(DEFAULT_WORKSPACE_LAYOUT.chatSize);
  });

  it('respects the pixel floors of both columns for a known width', () => {
    const width = 1000;
    expect(clampChatSize(20, width)).toBe((CHAT_MIN_PX / width) * 100);
    expect(clampChatSize(80, width)).toBe(100 - (WORKSPACE_MIN_PX / width) * 100);
    expect(clampChatSize(50, width)).toBe(50);
  });

  it('splits evenly when both floors cannot fit', () => {
    expect(clampChatSize(30, 600)).toBe(50);
  });

  it('always produces a value the contract accepts', () => {
    for (const size of [-10, 0, 19.9, 20, 50, 80, 80.1, 500]) {
      for (const width of [undefined, 400, 800, 1216, 4000]) {
        const layout = { ...valid, chatSize: clampChatSize(size, width) };
        expect(WorkspaceLayout.safeParse(layout).success, `${size}@${width}`).toBe(true);
      }
    }
  });
});

describe('workspace store', () => {
  it('starts chat-only with no panels', () => {
    const store = createWorkspaceStore();
    expect(store.getState().layout).toEqual(DEFAULT_WORKSPACE_LAYOUT);
  });

  it('toggles between chat and split and always re-opens expanded', () => {
    const store = createWorkspaceStore();
    store.getState().toggleWorkspace();
    expect(store.getState().layout.mode).toBe('split');
    store.getState().setCollapsed(true);
    expect(store.getState().layout.workspaceCollapsed).toBe(true);
    store.getState().setWorkspaceOpen(true);
    expect(store.getState().layout).toMatchObject({ mode: 'split', workspaceCollapsed: false });
    store.getState().toggleWorkspace();
    expect(store.getState().layout.mode).toBe('chat');
  });

  it('clamps chat size on write', () => {
    const store = createWorkspaceStore();
    store.getState().setChatSize(3);
    expect(store.getState().layout.chatSize).toBe(20);
    store.getState().setChatSize(70, 1000);
    expect(store.getState().layout.chatSize).toBe(64);
  });

  it('adds panels with unique ids, focuses them and opens the workspace', () => {
    const store = createWorkspaceStore();
    expect(store.getState().addPanel('live_browser')).toBe('live-browser');
    expect(store.getState().addPanel('live_browser')).toBe('live-browser-2');
    expect(store.getState().layout).toMatchObject({
      mode: 'split',
      activePanelId: 'live-browser-2',
    });
  });

  it('refuses panels beyond the contract limit', () => {
    const store = createWorkspaceStore();
    for (let i = 0; i < MAX_PANELS; i += 1)
      expect(store.getState().addPanel('test_plan')).not.toBeNull();
    expect(store.getState().addPanel('test_plan')).toBeNull();
    expect(WorkspaceLayout.safeParse(store.getState().layout).success).toBe(true);
  });

  it('enters and exits fullscreen for the active panel only when one exists', () => {
    const store = createWorkspaceStore();
    store.getState().toggleFullscreen();
    expect(store.getState().layout.fullscreenPanelId).toBeNull();

    store.getState().addPanel('test_plan');
    store.getState().toggleFullscreen();
    expect(store.getState().layout.fullscreenPanelId).toBe('test-plan');
    store.getState().exitFullscreen();
    expect(store.getState().layout.fullscreenPanelId).toBeNull();
  });

  it('leaves fullscreen when the workspace is collapsed, closed or the panel is closed', () => {
    for (const leave of ['collapse', 'close', 'closePanel'] as const) {
      const store = createWorkspaceStore();
      store.getState().addPanel('test_plan');
      store.getState().toggleFullscreen();
      if (leave === 'collapse') store.getState().setCollapsed(true);
      if (leave === 'close') store.getState().setWorkspaceOpen(false);
      if (leave === 'closePanel') store.getState().closePanel('test-plan');
      expect(store.getState().layout.fullscreenPanelId, leave).toBeNull();
    }
  });

  it('activates the neighbour when the active panel is closed', () => {
    const store = createWorkspaceStore(valid);
    store.getState().closePanel('b');
    expect(store.getState().layout.activePanelId).toBe('a');
    store.getState().closePanel('a');
    expect(store.getState().layout).toMatchObject({ activePanelId: null, panels: [] });
  });

  it('keeps the layout contract-valid through every action, including closing referenced panels', () => {
    const store = createWorkspaceStore();
    const check = (step: string) =>
      expect(WorkspaceLayout.safeParse(store.getState().layout).success, step).toBe(true);
    const api = store.getState();
    api.addPanel('test_plan');
    api.addPanel('live_browser');
    api.addPanel('api_inspector');
    api.toggleFullscreen('live-browser');
    check('fullscreen');
    api.closePanel('live-browser'); // both the active and the fullscreen panel
    check('close active + fullscreen');
    expect(store.getState().layout.fullscreenPanelId).toBeNull();
    expect(store.getState().layout.activePanelId).toBe('api-inspector');
    api.setActivePanel('missing');
    check('activate missing');
    api.closePanel('api-inspector');
    api.closePanel('test-plan');
    check('close last');
    expect(store.getState().layout.activePanelId).toBeNull();
    api.addPanel('run_summary');
    api.toggleFullscreen();
    api.closeAllPanels();
    check('close all');
    expect(store.getState().layout).toMatchObject({ activePanelId: null, fullscreenPanelId: null });
  });

  it('scopes the workspace to Skill Mode; the dev page gets its own unsynced store', () => {
    expect(workspaceForPath('/')).toBe(useWorkspace);
    for (const path of ['/agents', '/connections', '/settings', '/olmayan-sayfa'])
      expect(workspaceForPath(path), path).toBeNull();
    const dev = workspaceForPath('/dev/workspace/');
    expect(dev).toBe(devWorkspace);
    expect(dev).not.toBe(useWorkspace);
    dev?.getState().addPanel('test_plan');
    expect(useWorkspace.getState().layout.panels).toEqual([]);
    dev?.getState().reset();
  });

  it('hydrates valid input and resets to default on invalid input', () => {
    const store = createWorkspaceStore();
    store.getState().hydrate(valid);
    expect(store.getState().layout).toEqual(valid);
    store.getState().hydrate({ nonsense: true });
    expect(store.getState().layout).toEqual(DEFAULT_WORKSPACE_LAYOUT);
  });
});

describe('panel registry', () => {
  it('has a complete definition for every panel kind in the contract', () => {
    expect(panelKinds.sort()).toEqual(
      [...WorkspaceLayout.shape.panels.element.shape.kind.options].sort(),
    );
    for (const kind of panelKinds) {
      const definition = panelRegistry[kind];
      expect(definition.kind).toBe(kind);
      expect(definition.minWidth).toBeGreaterThanOrEqual(WORKSPACE_MIN_PX);
      expect(definition.phase).toBeGreaterThan(1);
      expect(t(definition.titleKey)).not.toBe(definition.titleKey);
      expect(t(definition.bodyKey)).not.toBe(definition.bodyKey);
      expect(definition.component).toBeDefined();
    }
  });
});
