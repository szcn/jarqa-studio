import type { ExecutionEvent } from '@studio/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatStore } from '../chat/store';
import { startDraftAutoOpen } from './draftAutoOpen';
import { openDraftPanel } from './draftsStore';
import { MAX_PANELS } from './layout';
import { createWorkspaceStore, onPanelReveal } from './store';

type DraftUpdated = Extract<ExecutionEvent, { type: 'workspace.draft.updated' }>;

let sequence = 0;
function draftUpdated(over: Partial<DraftUpdated['payload']> = {}): ExecutionEvent {
  sequence += 1;
  return {
    v: 1,
    id: `e${sequence}`,
    agentId: null,
    sequence,
    timestamp: '2026-12-19T09:00:00.000Z',
    sessionId: 'c1',
    runId: null,
    stepId: null,
    type: 'workspace.draft.updated',
    payload: {
      draftId: 'd1',
      conversationId: 'c1',
      kind: 'skill',
      iteration: 1,
      status: 'draft',
      ...over,
    },
  } as ExecutionEvent;
}

function rig(options: { activeId?: string | null; noWorkspace?: boolean } = {}) {
  let emit: (event: ExecutionEvent) => void = () => {};
  const chat = createChatStore();
  chat.setState({ activeId: options.activeId === undefined ? 'c1' : options.activeId });
  const store = createWorkspaceStore();
  const readTitle = vi.fn(async (draftId: string) => `Başlık ${draftId}`);
  const stop = startDraftAutoOpen(
    {
      onEvent: (listener) => {
        emit = listener;
        return () => {
          emit = () => {};
        };
      },
    },
    { chat, workspace: () => (options.noWorkspace ? null : store), readTitle },
  );
  return {
    chat,
    store,
    stop,
    readTitle,
    emit: (event: ExecutionEvent) => emit(event),
    panels: () => store.getState().layout.panels,
    layout: () => store.getState().layout,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('a draft opens its panel by itself', () => {
  it('opens the panel of a draft written in the conversation on screen, titled after it', async () => {
    const { emit, panels, layout } = rig();
    emit(draftUpdated());
    expect(panels()).toMatchObject([
      { kind: 'skill_editor', target: { draftId: 'd1', conversationId: 'c1' } },
    ]);
    expect(layout().mode).toBe('split');
    expect(layout().activePanelId).toBe(panels()[0]!.id);
    await vi.waitFor(() => expect(panels()[0]!.title).toBe('Başlık d1'));
  });

  it('opens each kind of draft in its own panel kind', async () => {
    const { emit, panels, readTitle } = rig();
    emit(draftUpdated({ draftId: 'a', kind: 'agent' }));
    emit(draftUpdated({ draftId: 'p', kind: 'plan' }));
    emit(draftUpdated({ draftId: 's', kind: 'selection' }));
    expect(panels().map((panel) => [panel.kind, panel.target.draftId])).toEqual([
      ['agent_editor', 'a'],
      ['test_plan', 'p'],
      ['task_selection', 's'],
    ]);
    // A definition's tab is named after it; a plan and a selection keep the panel kind's name.
    await vi.waitFor(() => expect(panels()[0]!.title).toBe('Başlık a'));
    expect(readTitle).toHaveBeenCalledExactlyOnceWith('a');
    expect(panels().map((panel) => panel.title)).toEqual(['Başlık a', undefined, undefined]);
  });

  it('opens one panel however often the same draft is updated', () => {
    const { emit, panels, readTitle } = rig();
    emit(draftUpdated({ iteration: 1 }));
    emit(draftUpdated({ iteration: 2 }));
    emit(draftUpdated({ iteration: 3, status: 'saved' }));
    expect(panels()).toHaveLength(1);
    expect(readTitle).toHaveBeenCalledTimes(1);
  });

  it('does not open again a panel the user closed, nor raise one behind another tab', () => {
    const { emit, panels, store, layout } = rig();
    emit(draftUpdated({ draftId: 'd1' }));
    emit(draftUpdated({ draftId: 'd2', kind: 'plan' }));
    const [first, second] = panels();
    expect(layout().activePanelId).toBe(second!.id);

    // The first draft changes while the user reads the second: nothing moves.
    emit(draftUpdated({ draftId: 'd1', iteration: 2 }));
    expect(layout().activePanelId).toBe(second!.id);

    store.getState().closePanel(first!.id);
    store.getState().setWorkspaceOpen(false);
    emit(draftUpdated({ draftId: 'd1', iteration: 3 }));
    emit(draftUpdated({ draftId: 'd2', iteration: 2 }));
    expect(panels().map((panel) => panel.id)).toEqual([second!.id]);
    expect(layout().mode).toBe('chat');
  });

  it('leaves a panel that is already open (stored layout, or opened from the card) alone', () => {
    const { emit, panels, store, layout, readTitle } = rig();
    openDraftPanel({ id: 'd1', kind: 'skill', title: 'Kullanıcının açtığı' }, { store });
    store.getState().setWorkspaceOpen(false);
    emit(draftUpdated());
    expect(panels()).toHaveLength(1);
    expect(panels()[0]!.title).toBe('Kullanıcının açtığı');
    expect(layout().mode).toBe('chat');
    expect(readTitle).not.toHaveBeenCalled();
  });

  it('ignores drafts of another conversation, discarded drafts and pages without a workspace', () => {
    const other = rig({ activeId: 'c2' });
    other.emit(draftUpdated());
    expect(other.panels()).toEqual([]);
    // The user opens that conversation later: the next update of the draft shows it.
    other.chat.setState({ activeId: 'c1' });
    other.emit(draftUpdated({ iteration: 2 }));
    expect(other.panels()).toHaveLength(1);

    const landing = rig({ activeId: null });
    landing.emit(draftUpdated());
    expect(landing.panels()).toEqual([]);
    // The user opens some other conversation from the landing page: the draft is dropped,
    // and going to its conversation later does not bring it up.
    landing.chat.setState({ activeId: 'c9' });
    landing.chat.setState({ activeId: 'c1' });
    expect(landing.panels()).toEqual([]);

    const discarded = rig();
    discarded.emit(draftUpdated({ status: 'discarded' }));
    expect(discarded.panels()).toEqual([]);

    const library = rig({ noWorkspace: true });
    library.emit(draftUpdated());
    expect(library.panels()).toEqual([]);
  });

  it('opens the draft of a first reply once the app has moved to the new conversation', () => {
    // The first message is sent from the new-conversation screen; the reply writes its draft
    // (and updates it) before the address has changed.
    const { emit, panels, chat, readTitle } = rig({ activeId: null });
    emit(draftUpdated({ iteration: 1 }));
    emit(draftUpdated({ iteration: 2 }));
    emit(draftUpdated({ draftId: 'p', kind: 'plan' }));
    emit(draftUpdated({ draftId: 'baska', conversationId: 'c2' }));
    emit(draftUpdated({ draftId: 'atilan', kind: 'agent' }));
    emit(draftUpdated({ draftId: 'atilan', kind: 'agent', status: 'discarded' }));
    expect(panels()).toEqual([]);

    chat.setState({ activeId: 'c1' });
    expect(panels().map((panel) => [panel.kind, panel.target.draftId])).toEqual([
      ['skill_editor', 'd1'],
      ['test_plan', 'p'],
    ]);
    expect(readTitle).toHaveBeenCalledTimes(1);
    // Once shown, later updates leave it alone like any other draft.
    emit(draftUpdated({ iteration: 3 }));
    expect(panels()).toHaveLength(2);
  });

  it('ignores other events, changes nothing at the panel limit and stops when asked', () => {
    const { emit, panels, store, stop, layout } = rig();
    emit({ ...draftUpdated(), type: 'question.asked' } as ExecutionEvent);
    expect(panels()).toEqual([]);

    for (let n = 0; n < MAX_PANELS; n += 1) store.getState().addPanel('agent_activity');
    const full = layout();
    emit(draftUpdated({ draftId: 'dolu' }));
    expect(layout()).toBe(full);

    store.getState().closeAllPanels();
    stop();
    emit(draftUpdated({ draftId: 'sonra' }));
    expect(panels()).toEqual([]);
  });

  it('never asks the narrow-screen layer to open: only a panel the user asked for does', () => {
    const { emit, store } = rig();
    const revealed = vi.fn();
    const off = onPanelReveal(revealed);
    emit(draftUpdated());
    expect(revealed).not.toHaveBeenCalled();
    // The card's "open in workspace" is the user's own request.
    openDraftPanel({ id: 'd1', kind: 'skill' }, { store });
    expect(revealed).toHaveBeenCalledExactlyOnceWith(store);
    off();
    openDraftPanel({ id: 'd1', kind: 'skill' }, { store });
    expect(revealed).toHaveBeenCalledTimes(1);
  });
});

describe('a composition’s draft (#374)', () => {
  it('does not open a second tab for the SKILL.md of a composition already open', async () => {
    const { workspaceDraftsApi } = await import('../api/workspaceDrafts');
    const { queryClient } = await import('../api/queries');
    const { skillDraft } = await import('../test/definitions');
    const get = vi
      .spyOn(workspaceDraftsApi, 'get')
      .mockImplementation(async (id) =>
        skillDraft(id, { conversationId: 'c1', compositionId: id === 'd1' ? 'comp-1' : null }),
      );
    const { emit, panels, store } = rig();
    store.getState().openPanel({ kind: 'skill_editor', target: { compositionId: 'comp-1' } });
    emit(draftUpdated({ draftId: 'd1' }));
    await vi.waitFor(() => expect(get).toHaveBeenCalledWith('d1'));
    // Another draft of the conversation still opens as before.
    emit(draftUpdated({ draftId: 'd2' }));
    await vi.waitFor(() => expect(panels()).toHaveLength(2));
    expect(panels().map((panel) => panel.target)).toEqual([
      { compositionId: 'comp-1' },
      { draftId: 'd2', conversationId: 'c1' },
    ]);
    queryClient.clear();
  });
});
