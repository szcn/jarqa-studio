import {
  DEFAULT_WORKSPACE_LAYOUT,
  WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES,
  type WorkspaceLayout,
} from '@studio/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FocusSuggestion } from '../viewmodel';
import {
  conversationPreferenceKey,
  conversationPreferenceScope,
  fitRecord,
  LOCAL_RECORDS_MAX,
  recordBytes,
  readRecord,
  startConversationWorkspace,
  toRecord,
  type ConversationWorkspaceOptions,
} from './layoutScope';
import { resetWorkspaceLayouts } from './resetLayouts';
import { createWorkspaceStore, type WorkspaceStoreApi } from './store';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

type Listener = (id: string | null) => void;

/** A product workspace with everything around it replaced by plain values. */
function setup(
  over: { storage?: ReturnType<typeof memoryStorage>; server?: Map<string, unknown> } = {},
) {
  const store = createWorkspaceStore();
  const storage = over.storage ?? memoryStorage();
  const server = over.server ?? new Map<string, unknown>();
  let globalLayout: WorkspaceLayout = DEFAULT_WORKSPACE_LAYOUT;
  let conversationId: string | null = null;
  let landing = true;
  const listeners = new Set<Listener>();
  const events = new Set<(event: never) => void>();
  const syncs = new Set<() => void>();
  const api = {
    // The fake server keeps `<scope>/<key>`, as the real one keeps scope and key apart.
    getPreferences: vi.fn(async (scope: string) => ({
      scope: scope as never,
      values: Object.fromEntries(
        [...server]
          .filter(([path]) => path.startsWith(`${scope}/`))
          .map(([path, value]) => [path.slice(scope.length + 1), value]),
      ) as never,
    })),
    putPreference: vi.fn(async (scope: string, key: string, value: unknown) => {
      server.set(`${scope}/${key}`, structuredClone(value));
      return { scope: scope as never, key, value: value as never, updatedAt: '' };
    }),
  };
  // The landing screen's workspace is the user-wide layout, mirrored as `startSync` does.
  const stopGlobal = store.subscribe((state) => {
    if (state.scope === null) globalLayout = state.layout;
  });
  const options: ConversationWorkspaceOptions = {
    store,
    conversation: {
      get: () => conversationId,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
    global: { get: () => globalLayout, set: (layout) => void (globalLayout = layout) },
    monitor: {
      onEvent: (listener) => {
        events.add(listener as never);
        return () => void events.delete(listener as never);
      },
      onSyncNeeded: (listener) => {
        syncs.add(listener);
        return () => void syncs.delete(listener);
      },
    } as ConversationWorkspaceOptions['monitor'],
    api: api as unknown as ConversationWorkspaceOptions['api'],
    isLanding: () => landing,
    storage,
  };
  const stop = startConversationWorkspace(options);
  return {
    store,
    storage,
    server,
    api,
    global: () => globalLayout,
    /** Opens a conversation the way the app does (`created`: by the first message on `/`). */
    open(id: string | null, created = false) {
      landing = created;
      conversationId = id;
      for (const listener of [...listeners]) listener(id);
      landing = id === null;
    },
    emit: (event: unknown) => {
      for (const listener of [...events]) listener(event as never);
    },
    stop: () => {
      stop();
      stopGlobal();
    },
  };
}

const kinds = (store: WorkspaceStoreApi) => store.getState().layout.panels.map((p) => p.kind);
const flush = async () => {
  await vi.advanceTimersByTimeAsync(400);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('conversation preference key', () => {
  it('is a valid preference key, different for different conversations', () => {
    const valid = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/;
    const ids = ['3f2a9c1e-77aa-4b0e-9d1c-0a1b2c3d4e5f', 'conv_1', 'conv-1', 'convZ1', 'ÇA', '1'];
    const keys = ids.map((id) => conversationPreferenceKey(id));
    for (const key of keys) {
      expect(key).toMatch(valid);
      expect(key!.length).toBeLessThanOrEqual(100);
    }
    expect(new Set(keys).size).toBe(ids.length);
    // Too long to be a key: remembered in this browser only.
    expect(conversationPreferenceKey('-'.repeat(60))).toBeNull();
  });
});

describe('workspace of a conversation', () => {
  it('KNOWN_ISSUES #47: the panels of one conversation are not open in another', async () => {
    const app = setup();
    app.open('a');
    app.store.getState().addPanel('test_plan', { draftId: 'd1', conversationId: 'a' });
    app.store.getState().addPanel('live_browser', { runId: 'r1' });
    app.store.getState().setChatSize(60);
    await flush();

    app.open('b');
    expect(app.store.getState().scope).toBe('b');
    expect(kinds(app.store)).toEqual([]);
    // The frame carries over: the workspace stays open at the size the user gave it.
    expect(app.store.getState().layout).toMatchObject({ mode: 'split', chatSize: 60 });
    expect(app.store.getState().follow.mode).toBe('auto');

    app.store.getState().addPanel('agent_activity');
    app.open('a');
    expect(kinds(app.store)).toEqual(['test_plan', 'live_browser']);
    app.open('b');
    expect(kinds(app.store)).toEqual(['agent_activity']);
    app.stop();
  });

  it('keeps the preferences of each conversation: mode, pin, timeline, sizes', async () => {
    const storage = memoryStorage();
    const server = new Map<string, unknown>();
    const app = setup({ storage, server });
    app.open('a');
    app.store.getState().addPanel('live_browser', { runId: 'r1' });
    app.store.getState().setPinned(true);
    app.store.getState().setTimelineOpen(true);
    app.store.getState().setTimelineSize(240);
    app.open('b');
    app.store.getState().addPanel('test_plan');
    app.store.getState().addPanel('agent_activity');
    app.store.getState().setActivePanel('test-plan');
    await flush();
    app.stop();

    // The server holds each conversation's record in that conversation's own scope, with
    // the follow mode and the pinned panel under their own keys.
    expect([...server.keys()].sort()).toEqual(
      [
        'workspace:a/followMode',
        'workspace:a/layout',
        'workspace:a/pinnedPanel',
        'workspace:b/followMode',
        'workspace:b/layout',
        'workspace:b/pinnedPanel',
      ].sort(),
    );
    expect(server.get('workspace:a/followMode')).toBe('manual');
    expect(server.get('workspace:a/pinnedPanel')).toBe('live-browser');
    expect(server.get('workspace:b/pinnedPanel')).toBeNull();
    // Nothing is written to the user-wide scope any more.
    expect(
      app.api.putPreference.mock.calls.every(([scope]) => scope.startsWith('workspace:')),
    ).toBe(true);

    // A reload: a new store, the same browser storage.
    const again = setup({ storage, server });
    again.open('a');
    expect(again.store.getState().follow.mode).toBe('pinned');
    expect(again.store.getState().timeline).toEqual({ open: true, size: 240 });
    expect(again.store.getState().layout.panels[0]).toMatchObject({ pinned: true });
    again.open('b');
    expect(again.store.getState().follow.mode).toBe('manual');
    expect(again.store.getState().layout.activePanelId).toBe('test-plan');
    expect(again.store.getState().timeline.open).toBe(false);
    again.stop();

    // Another browser: nothing local, the server record is adopted.
    const other = setup({ server });
    other.open('a');
    await flush();
    expect(kinds(other.store)).toEqual(['live_browser']);
    expect(other.store.getState().follow.mode).toBe('pinned');
    other.stop();
  });

  it('what follows is not stored: a reload starts with the stored panel and nothing waiting', async () => {
    const storage = memoryStorage();
    const app = setup({ storage });
    app.open('a');
    const step: FocusSuggestion = {
      kind: 'ui_step',
      panel: 'live_browser',
      target: { runId: 'r1' },
      priority: 60,
      reason: '',
      at: '',
      sourceSequence: 1,
    };
    app.store
      .getState()
      .dispatchFollow({ type: 'suggest', suggestion: step, busy: false, shownDone: false });
    await flush();
    app.stop();
    const again = setup({ storage });
    again.open('a');
    expect(kinds(again.store)).toEqual(['live_browser']);
    expect(again.store.getState().follow).toMatchObject({ shown: null, pending: null });
    again.stop();
  });

  it('the first message of a new conversation takes the landing screen panels with it', () => {
    const app = setup();
    app.store.getState().addPanel('agent_activity');
    app.store.getState().addPanel('test_plan', { draftId: 'd9', conversationId: 'other' });
    expect(app.global().panels).toHaveLength(2);

    app.open('new', true);
    // Its own and unbound panels come along; a panel naming another conversation never does.
    expect(kinds(app.store)).toEqual(['agent_activity']);
    // Moved, not copied: the next new conversation starts with an empty workspace.
    expect(app.global().panels).toEqual([]);
    app.open(null);
    expect(app.store.getState().scope).toBeNull();
    expect(kinds(app.store)).toEqual([]);
    app.stop();
  });

  it('opening an existing conversation never brings the landing screen panels along', () => {
    const app = setup();
    app.store.getState().addPanel('agent_activity');
    app.open('existing');
    expect(kinds(app.store)).toEqual([]);
    // They are still where the user left them.
    app.open(null);
    expect(kinds(app.store)).toEqual(['agent_activity']);
    app.stop();
  });

  it('a change of the conversation on screen never writes to another conversation', async () => {
    const app = setup();
    app.open('a');
    app.store.getState().addPanel('test_plan');
    app.open('b');
    await flush();
    app.api.putPreference.mockClear();
    app.store.getState().addPanel('live_browser', { runId: 'r1' });
    await flush();
    const scopes = app.api.putPreference.mock.calls.map((call) => call[0]);
    expect(scopes.length).toBeGreaterThan(0);
    expect(new Set(scopes)).toEqual(new Set([conversationPreferenceScope('b')]));
    // And the user-wide layout was not touched by either conversation.
    expect(app.global()).toEqual(DEFAULT_WORKSPACE_LAYOUT);
    app.stop();
  });

  it('follows a change made elsewhere to the conversation on screen, and only to it', async () => {
    const app = setup();
    app.open('a');
    await flush();
    const elsewhere = createWorkspaceStore();
    elsewhere.getState().addPanel('test_matrix', { runId: 'r7' });
    app.server.set('workspace:b/layout', toRecord(elsewhere.getState()));
    app.emit({
      type: 'preferences.updated',
      payload: { scope: conversationPreferenceScope('b'), key: 'layout' },
    });
    await flush();
    expect(kinds(app.store)).toEqual([]);

    // The small keys are mirrors: their events cause no read.
    app.server.set('workspace:a/layout', toRecord(elsewhere.getState()));
    app.api.getPreferences.mockClear();
    app.emit({
      type: 'preferences.updated',
      payload: { scope: conversationPreferenceScope('a'), key: 'followMode' },
    });
    await flush();
    expect(app.api.getPreferences).not.toHaveBeenCalled();
    expect(kinds(app.store)).toEqual([]);
    app.emit({
      type: 'preferences.updated',
      payload: { scope: conversationPreferenceScope('a'), key: 'layout' },
    });
    await flush();
    expect(kinds(app.store)).toEqual(['test_matrix']);
    app.stop();
  });

  it('moves a record written under the old key into the conversation scope, once', async () => {
    const server = new Map<string, unknown>();
    const old = createWorkspaceStore();
    old.getState().addPanel('test_matrix', { runId: 'r7' });
    server.set(`workspace/${conversationPreferenceKey('a')}`, toRecord(old.getState()));
    const app = setup({ server });
    app.open('a');
    await flush();
    expect(kinds(app.store)).toEqual(['test_matrix']);
    expect(server.get('workspace:a/layout')).toEqual(toRecord(old.getState()));

    // The next browser finds it in the conversation's scope and never asks for the old one.
    const other = setup({ server });
    other.open('a');
    await flush();
    expect(kinds(other.store)).toEqual(['test_matrix']);
    expect(other.api.getPreferences.mock.calls.map(([scope]) => scope)).toEqual(['workspace:a']);
    other.stop();
    app.stop();
  });

  it('a conversation without any stored record is passed over silently', async () => {
    const app = setup();
    app.open('a');
    await flush();
    expect(kinds(app.store)).toEqual([]);
    expect(app.api.putPreference).not.toHaveBeenCalled();
    expect(app.api.getPreferences.mock.calls.map(([scope]) => scope)).toEqual([
      'workspace:a',
      'workspace',
    ]);
    app.stop();
  });

  it('the follow mode under its own key is the word when both are stored', async () => {
    const server = new Map<string, unknown>();
    const elsewhere = createWorkspaceStore();
    elsewhere.getState().addPanel('test_matrix', { runId: 'r7' });
    server.set('workspace:a/layout', { ...toRecord(elsewhere.getState()), mode: 'auto' });
    server.set('workspace:a/followMode', 'manual');
    const app = setup({ server });
    app.open('a');
    await flush();
    expect(app.store.getState().follow.mode).toBe('manual');
    app.stop();
  });

  it('reads a stored record panel by panel: invalid ones are left out, unknown ones kept apart', () => {
    const base = toRecord(createWorkspaceStore().getState());
    const definition = readRecord({
      ...base,
      mode: 'manual',
      timeline: { open: true, size: 9999 },
      layout: {
        ...base.layout,
        panels: [
          { id: 'ok', kind: 'test_plan' },
          { id: 'bad', kind: 'test_plan', target: { runId: 'r' } },
          { id: 'new', kind: 'smart_screen' },
        ],
      },
      unknownPanels: [{ id: 'older', kind: 'gone_kind' }, { id: 'ok', kind: 'clash' }, 'x'],
    });
    expect(definition?.layout.panels.map((panel) => panel.id)).toEqual(['ok']);
    expect(definition?.issues).toHaveLength(1);
    expect(definition?.unknownPanels).toEqual([
      { id: 'new', kind: 'smart_screen' },
      { id: 'older', kind: 'gone_kind' },
    ]);
    expect(definition?.mode).toBe('manual');
    expect(definition?.timeline).toEqual({ open: true, size: 480 });
    expect(readRecord({ v: 2, layout: base.layout })).toBeUndefined();
    expect(readRecord({ v: 1, layout: 'x' })).toBeUndefined();
  });

  it('remembers a bounded number of conversations in this browser', () => {
    const app = setup();
    for (let i = 0; i < LOCAL_RECORDS_MAX + 5; i += 1) {
      app.open(`c${i}`);
      app.store.getState().addPanel('test_plan');
    }
    const records = [...app.storage.data.keys()].filter((key) => key.includes('workspace.conv:'));
    expect(records.length).toBeLessThanOrEqual(LOCAL_RECORDS_MAX);
    expect(records).not.toContain('jarqa-studio:pref:workspace.conv:c0');
    app.stop();
  });
});

describe('the stored record fits the server limit', () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const big = (): Parameters<typeof fitRecord>[0] => {
    const panels = Array.from({ length: 12 }, (_, n) => ({
      id: `panel-${n}`,
      kind: 'live_browser' as const,
      pinned: n === 3,
      title: 'ş'.repeat(200),
      target: { runId: uuid(n), stepId: uuid(100 + n), caseId: uuid(200 + n) },
    }));
    return {
      v: 1,
      layout: { ...DEFAULT_WORKSPACE_LAYOUT, panels, activePanelId: 'panel-7' },
      mode: 'manual',
      timeline: { open: false, size: 30 },
      unknownPanels: Array.from({ length: 6 }, (_, n) => ({
        id: `u${n}`,
        kind: 'k'.repeat(64),
        title: 'ğ'.repeat(200),
      })),
    };
  };

  it('leaves a record that fits as it is', () => {
    const small = { ...big(), unknownPanels: [] };
    small.layout = { ...small.layout, panels: small.layout.panels.slice(0, 2) };
    expect(fitRecord(small)).toBe(small);
  });

  it('measures UTF-8 bytes, drops titles, unknown cards, then tabs off screen; keeps the active and the pinned', () => {
    const record = big();
    expect(recordBytes(record)).toBeGreaterThan(WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES);
    const fitted = fitRecord(record);
    expect(recordBytes(fitted)).toBeLessThanOrEqual(WORKSPACE_LAYOUT_PREFERENCE_MAX_BYTES);
    // Titles go first: here that is enough, nothing else is lost.
    expect(fitted.layout.panels).toHaveLength(12);
    expect(fitted.layout.panels.every((panel) => panel.title === undefined)).toBe(true);

    // A tight limit: tabs off screen go, the active and the pinned stay.
    const tight = fitRecord(record, 1200);
    expect(recordBytes(tight)).toBeLessThanOrEqual(1200);
    expect(tight.unknownPanels).toEqual([]);
    const ids = tight.layout.panels.map((panel) => panel.id);
    expect(ids).toContain('panel-7');
    expect(ids).toContain('panel-3');
    expect(ids.length).toBeLessThan(12);
  });
});

describe('B71-02: Settings › reset the layout', () => {
  /** The server side of `DELETE /api/workspace-layouts`, on the fake server map. */
  const resetOn = (server: Map<string, unknown>) =>
    vi.fn(async () => {
      let conversations = 0;
      const global = server.delete('workspace/layout');
      for (const path of [...server.keys()]) {
        if (!path.startsWith('workspace:')) continue;
        const key = path.slice(path.indexOf('/') + 1);
        if (!['layout', 'followMode', 'pinnedPanel'].includes(key)) continue;
        if (key === 'layout') conversations += 1;
        server.delete(path);
      }
      return { global, conversations };
    });

  it('stores the reset: after a reload every conversation opens with the default layout', async () => {
    const storage = memoryStorage();
    const server = new Map<string, unknown>();
    const app = setup({ storage, server });
    app.open('a');
    app.store.getState().setWorkspaceOpen(true);
    app.store.getState().setChatSize(29.63);
    app.store.getState().addPanel('test_plan');
    await flush();
    app.open('b');
    app.store.getState().setChatSize(70);
    await flush();
    app.open('a');
    expect(app.store.getState().layout.chatSize).toBe(29.63);

    const globalSet = vi.fn();
    const reset = resetOn(server);
    const result = await resetWorkspaceLayouts({
      api: { resetWorkspaceLayouts: reset },
      store: app.store,
      global: { set: globalSet, flush: async () => {} },
      storage,
    });
    expect(result).toEqual({ global: false, conversations: 2 });
    expect(reset).toHaveBeenCalledTimes(1);
    // The workspace on screen is the default, still in its own conversation.
    expect(app.store.getState().scope).toBe('a');
    expect(app.store.getState().layout).toEqual(DEFAULT_WORKSPACE_LAYOUT);
    expect(globalSet).toHaveBeenCalledWith(DEFAULT_WORKSPACE_LAYOUT);
    await flush();
    // The open conversation's record is written again, as the default.
    expect(readRecord(server.get('workspace:a/layout'))?.layout).toEqual(DEFAULT_WORKSPACE_LAYOUT);
    expect(server.has('workspace:b/layout')).toBe(false);
    app.stop();
    await flush();

    // A reload: the same browser storage and server. Neither conversation brings its old layout.
    const again = setup({ storage, server });
    again.open('b');
    expect(again.store.getState().layout.chatSize).toBe(DEFAULT_WORKSPACE_LAYOUT.chatSize);
    expect(again.store.getState().layout.mode).toBe('chat');
    await flush();
    expect(server.has('workspace:b/layout')).toBe(false);
    again.open('a');
    expect(again.store.getState().layout).toEqual(DEFAULT_WORKSPACE_LAYOUT);
    again.stop();
  });

  it('changes nothing when the server refuses', async () => {
    const storage = memoryStorage();
    const server = new Map<string, unknown>();
    const app = setup({ storage, server });
    app.open('a');
    app.store.getState().setChatSize(30);
    await flush();
    const before = structuredClone(app.store.getState().layout);
    const stored = new Map(storage.data);
    const globalSet = vi.fn();
    await expect(
      resetWorkspaceLayouts({
        api: { resetWorkspaceLayouts: vi.fn(async () => Promise.reject(new Error('500'))) },
        store: app.store,
        global: { set: globalSet, flush: async () => {} },
        storage,
      }),
    ).rejects.toThrow('500');
    expect(app.store.getState().layout).toEqual(before);
    expect(storage.data).toEqual(stored);
    expect(globalSet).not.toHaveBeenCalled();
    app.stop();
  });
});
