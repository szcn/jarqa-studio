import { describe, expect, it } from 'vitest';
import { openJiraPanel } from '../chat/jira/panel';
import type { FocusSuggestion } from '../viewmodel';
import { openDraftPanel } from './draftsStore';
import { MAX_PANELS } from './layout';
import { createWorkspaceStore, type WorkspaceStoreApi } from './store';

function suggest(
  kind: FocusSuggestion['kind'],
  panel: FocusSuggestion['panel'],
  target: FocusSuggestion['target'],
  priority: number,
): FocusSuggestion {
  return { kind, panel, target, priority, reason: kind, at: '', sourceSequence: 1 };
}
const login = suggest('ui_step', 'live_browser', { runId: 'r1', stepId: 's1' }, 60);
const apiStep = suggest('api_step', 'api_inspector', { runId: 'r1', stepId: 's2' }, 60);
const question = suggest('question', 'user_input_request', { questionId: 'q1' }, 100);

/** A workspace of conversation `c1`, as `layoutScope` leaves it. */
function conversationStore(): WorkspaceStoreApi {
  const store = createWorkspaceStore();
  store.getState().enterScope('c1', { layout: store.getState().layout });
  return store;
}
const offer = (store: WorkspaceStoreApi, suggestion: FocusSuggestion | null, busy = false) =>
  store.getState().dispatchFollow({ type: 'suggest', suggestion, busy, shownDone: false });
const active = (store: WorkspaceStoreApi) => {
  const { layout } = store.getState();
  return layout.panels.find((panel) => panel.id === layout.activePanelId);
};
const mode = (store: WorkspaceStoreApi) => store.getState().follow.mode;

describe('following in the store', () => {
  it('auto: a suggestion opens its panel and the workspace, the next one takes the screen', () => {
    const store = conversationStore();
    offer(store, login);
    expect(store.getState().layout).toMatchObject({ mode: 'split', workspaceCollapsed: false });
    expect(active(store)).toMatchObject({ kind: 'live_browser', target: login.target });

    offer(store, apiStep);
    expect(active(store)).toMatchObject({ kind: 'api_inspector', target: apiStep.target });
    expect(store.getState().layout.panels.map((panel) => panel.kind)).toEqual([
      'live_browser',
      'api_inspector',
    ]);
    expect(mode(store)).toBe('auto');
  });

  it('a run kind has one tab: the next step points it at the new target', () => {
    const store = conversationStore();
    offer(store, login);
    offer(store, suggest('ui_step', 'live_browser', { runId: 'r1', stepId: 's3' }, 60));
    expect(store.getState().layout.panels).toHaveLength(1);
    expect(active(store)?.target).toEqual({ runId: 'r1', stepId: 's3' });
  });

  it('acceptance 3: pin the browser, the API step leaves it alone, auto brings the current step', () => {
    const store = conversationStore();
    offer(store, login);
    store.getState().setPinned(true);
    expect(mode(store)).toBe('pinned');
    expect(active(store)).toMatchObject({ kind: 'live_browser', pinned: true });

    offer(store, apiStep);
    expect(active(store)).toMatchObject({ kind: 'live_browser', pinned: true });
    expect(store.getState().layout.panels).toHaveLength(1);
    expect(store.getState().follow.pending).toBe(apiStep);

    // Not even a question takes a pinned panel; it waits as a call beside it.
    offer(store, question);
    expect(active(store)).toMatchObject({ kind: 'live_browser', pinned: true });
    expect(store.getState().follow.pending?.kind).toBe('question');
    store.getState().showPending();
    expect(active(store)?.kind).toBe('live_browser');

    offer(store, apiStep);
    store.getState().returnToAuto();
    expect(mode(store)).toBe('auto');
    expect(active(store)).toMatchObject({
      kind: 'api_inspector',
      target: apiStep.target,
      pinned: false,
    });
    expect(store.getState().layout.panels.some((panel) => panel.pinned)).toBe(false);
    expect(store.getState().follow.pending).toBeNull();
  });

  it('auto → manual (a tab is chosen) → pinned → auto', () => {
    const store = conversationStore();
    offer(store, login);
    offer(store, apiStep);
    store.getState().setActivePanel('live-browser');
    expect(mode(store)).toBe('manual');

    offer(store, suggest('api_step', 'api_inspector', { runId: 'r1', stepId: 's4' }, 60));
    expect(active(store)?.kind).toBe('live_browser');
    // The tab in the background was not touched either.
    expect(store.getState().layout.panels[1]?.target).toEqual(apiStep.target);

    store.getState().setPinned(true);
    expect(mode(store)).toBe('pinned');
    store.getState().setPinned(false);
    expect(mode(store)).toBe('manual');
    store.getState().setPinned(true);

    store.getState().returnToAuto();
    expect(mode(store)).toBe('auto');
    expect(active(store)).toMatchObject({
      kind: 'api_inspector',
      target: { runId: 'r1', stepId: 's4' },
    });
  });

  it('choosing another tab releases the pin; choosing the pinned tab again changes nothing', () => {
    const store = conversationStore();
    offer(store, login);
    offer(store, apiStep);
    store.getState().setPinned(true);
    store.getState().setActivePanel('api-inspector');
    expect(mode(store)).toBe('pinned');
    store.getState().setActivePanel('live-browser');
    expect(mode(store)).toBe('manual');
    expect(store.getState().layout.panels.some((panel) => panel.pinned)).toBe(false);
  });

  it('closing the pinned panel ends the pin', () => {
    const store = conversationStore();
    offer(store, login);
    offer(store, apiStep);
    store.getState().setPinned(true);
    store.getState().closePanel('api-inspector');
    expect(mode(store)).toBe('manual');
    expect(active(store)?.kind).toBe('live_browser');
  });

  it('busy hands: the change waits, then comes by itself', () => {
    const store = conversationStore();
    offer(store, login);
    offer(store, apiStep, true);
    expect(active(store)?.kind).toBe('live_browser');
    expect(store.getState().follow.pendingReason).toBe('busy');
    store.getState().dispatchFollow({ type: 'idle', shownDone: false });
    expect(active(store)?.kind).toBe('api_inspector');
  });

  it('a panel that opens by itself stays in the background unless the user follows', () => {
    const store = conversationStore();
    offer(store, login);
    store.getState().setPinned(true);
    const id = openDraftPanel({ id: 'd1', kind: 'skill' }, { store, reveal: false });
    expect(id).not.toBeNull();
    expect(active(store)).toMatchObject({ kind: 'live_browser', pinned: true });
    expect(store.getState().layout.panels.map((panel) => panel.kind)).toEqual([
      'live_browser',
      'skill_editor',
    ]);
    // Raising it again by itself is refused too.
    openDraftPanel({ id: 'd1', kind: 'skill' }, { store, reveal: false });
    expect(active(store)?.kind).toBe('live_browser');

    // Asked for by the user ("open in workspace"): it comes, and the pin is released.
    openDraftPanel({ id: 'd1', kind: 'skill' }, { store });
    expect(active(store)?.kind).toBe('skill_editor');
    expect(mode(store)).toBe('manual');
  });

  it('auto: a draft that opens by itself does not push away the question being answered', () => {
    const store = conversationStore();
    offer(store, question);
    expect(active(store)?.kind).toBe('user_input_request');
    // The agent writes a draft meanwhile: its tab is added, behind the question.
    openDraftPanel({ id: 'd1', kind: 'skill' }, { store, reveal: false });
    expect(active(store)?.kind).toBe('user_input_request');
    expect(store.getState().layout.panels.map((panel) => panel.kind)).toEqual([
      'user_input_request',
      'skill_editor',
    ]);
    // Raising it by itself is refused as well; following is untouched.
    openDraftPanel({ id: 'd1', kind: 'skill' }, { store, reveal: false });
    expect(active(store)?.kind).toBe('user_input_request');
    expect(mode(store)).toBe('auto');
    expect(store.getState().follow.shown?.priority).toBe(100);
    // The follow machine decides: the draft's suggestion (50) waits behind the question (100) …
    const draft = suggest('skill_draft', 'skill_editor', { draftId: 'd1' }, 50);
    offer(store, draft);
    expect(active(store)?.kind).toBe('user_input_request');
    expect(store.getState().follow.pendingReason).toBe('priority');
    // … and comes once the question is answered (the question no longer suggested).
    store
      .getState()
      .dispatchFollow({ type: 'suggest', suggestion: draft, busy: false, shownDone: true });
    expect(active(store)).toMatchObject({ kind: 'skill_editor', target: { draftId: 'd1' } });
  });

  it('the same conversation read again keeps what is followed, waiting and called out', () => {
    const store = conversationStore();
    offer(store, login);
    store.getState().setPinned(true);
    offer(store, question);
    expect(store.getState().follow.pending?.kind).toBe('question');
    // The server copy arrives (first pull, reconnect, another tab) with the same layout.
    const copy = structuredClone(store.getState().layout);
    store.getState().enterScope('c1', { layout: copy, mode: 'manual' });
    expect(store.getState().follow).toMatchObject({
      mode: 'pinned',
      pending: question,
      latest: question,
    });
    // "Otomatiğe dön" still brings what waited.
    store.getState().returnToAuto();
    expect(active(store)?.kind).toBe('user_input_request');
    // Another tab closed the question's panel: it is no longer "on screen".
    store.getState().enterScope('c1', {
      layout: { ...store.getState().layout, panels: [], activePanelId: null },
    });
    expect(store.getState().follow.shown).toBeNull();
    expect(store.getState().follow.latest).toBe(question);
    // Another conversation starts afresh.
    store.getState().enterScope('c2', { layout: copy });
    expect(store.getState().follow).toMatchObject({ latest: null, pending: null, shown: null });
  });

  it('auto: a draft that arrives takes the screen and following goes on', () => {
    const store = conversationStore();
    openDraftPanel({ id: 'd1', kind: 'skill' }, { store, reveal: false });
    expect(active(store)?.kind).toBe('skill_editor');
    expect(mode(store)).toBe('auto');
  });

  it('a workspace the user closed is not opened again by a suggestion', () => {
    const store = conversationStore();
    offer(store, login);
    store.getState().setWorkspaceOpen(false);
    offer(store, apiStep);
    expect(store.getState().layout.mode).toBe('chat');
    // The tab is ready for when the user opens it.
    expect(active(store)?.kind).toBe('api_inspector');
    store.getState().setWorkspaceOpen(true);
    offer(store, question);
    store.getState().setCollapsed(true);
    offer(store, login);
    expect(store.getState().layout.workspaceCollapsed).toBe(true);
  });

  it('refuses a suggestion whose target the panel cannot show, and says so', () => {
    const store = conversationStore();
    offer(store, suggest('ui_step', 'live_browser', { draftId: 'd1' }, 60));
    offer(store, suggest('ui_step', 'live_browser', {}, 60));
    offer(
      store,
      suggest('ui_step', 'html_widget' as FocusSuggestion['panel'], { runId: 'r1' }, 60),
    );
    expect(store.getState().layout.panels).toEqual([]);
    expect(store.getState().issues.map((issue) => issue.type)).toEqual([
      'invalid_target',
      'invalid_target',
      'invalid_target',
    ]);
    // A valid one afterwards is not held back by the refused ones.
    offer(store, login);
    expect(active(store)?.kind).toBe('live_browser');
  });

  it('at the panel limit a suggestion reuses its tab or is reported, never evicts', () => {
    const store = conversationStore();
    for (let i = 0; i < MAX_PANELS; i += 1) {
      store.getState().addPanel('test_plan', { draftId: `d${i}` }, undefined, { by: 'auto' });
    }
    offer(store, login);
    expect(store.getState().layout.panels).toHaveLength(MAX_PANELS);
    expect(store.getState().issues.at(-1)?.type).toBe('limit');
  });

  it('a workspace without a conversation has no modes: choosing a tab changes nothing', () => {
    const store = createWorkspaceStore();
    store.getState().addPanel('test_plan');
    store.getState().addPanel('live_browser');
    store.getState().setActivePanel('test-plan');
    store.getState().setWorkspaceOpen(false);
    expect(store.getState().follow).toMatchObject({ mode: 'auto', dismissed: false });
  });

  it('an unknown panel can be selected and closed; selecting it is a choice of the user', () => {
    const store = conversationStore();
    store.getState().enterScope('c1', {
      layout: store.getState().layout,
      unknownPanels: [{ id: 'u1', kind: 'smart_screen' }],
    });
    offer(store, login);
    store.getState().selectUnknownPanel('u1');
    expect(store.getState().activeUnknownId).toBe('u1');
    expect(mode(store)).toBe('manual');
    store.getState().setActivePanel('live-browser');
    expect(store.getState().activeUnknownId).toBeNull();
    store.getState().closeUnknownPanel('u1');
    expect(store.getState().unknownPanels).toEqual([]);
  });
});

describe('W8: one tab per task graph', () => {
  const graphView: FocusSuggestion = {
    ...suggest('view', 'multi_agent', { graphId: 'g2' }, 70),
    view: 'parallel_execution',
    companions: [{ panel: 'workflow_graph', target: { graphId: 'g2' } }],
  };
  /** `c1`'s newest graph is `g2`; `c9`'s is unknown. */
  const newestGraph = (conversationId: string) => (conversationId === 'c1' ? 'g2' : null);
  function graphStore(): WorkspaceStoreApi {
    const store = createWorkspaceStore(undefined, { newestGraph });
    store.getState().enterScope('c1', { layout: store.getState().layout });
    return store;
  }
  const kinds = (store: WorkspaceStoreApi) =>
    store.getState().layout.panels.map((panel) => panel.kind);

  it('the parallel view reuses the tab opened by hand from the chat (`{conversationId}`)', () => {
    const store = graphStore();
    const manual = store.getState().openPanel({
      kind: 'multi_agent',
      target: { conversationId: 'c1' },
    });
    store.getState().returnToAuto();
    offer(store, graphView);
    expect(kinds(store)).toEqual(['multi_agent', 'workflow_graph']);
    expect(store.getState().layout.activePanelId).toBe(manual);
    // The tab keeps its own target: it still follows the conversation's newest graph.
    expect(active(store)?.target).toEqual({ conversationId: 'c1' });
  });

  it('the chat button finds the parallel view’s `{graphId}` tab of that conversation', () => {
    const store = graphStore();
    offer(store, graphView);
    const opened = store.getState().layout.activePanelId;
    expect(store.getState().findPanel('multi_agent', { conversationId: 'c1' })?.id).toBe(opened);
    expect(store.getState().findPanel('multi_agent', { graphId: 'g2' })?.id).toBe(opened);
    // Another conversation, an older graph, a focused task: not the same tab.
    expect(store.getState().findPanel('multi_agent', { conversationId: 'c9' })).toBeUndefined();
    expect(store.getState().findPanel('multi_agent', { graphId: 'g1' })).toBeUndefined();
    expect(
      store.getState().findPanel('multi_agent', { graphId: 'g2', graphTaskId: 't1' }),
    ).toBeUndefined();
  });

  it('without a known newest graph the two targets stay apart (nothing is guessed)', () => {
    const store = createWorkspaceStore();
    store.getState().enterScope('c1', { layout: store.getState().layout });
    store.getState().openPanel({ kind: 'multi_agent', target: { conversationId: 'c1' } });
    expect(store.getState().findPanel('multi_agent', { graphId: 'g2' })).toBeUndefined();
    // Other kinds never read `conversationId` as a graph.
    expect(store.getState().findPanel('test_plan', { conversationId: 'c1' })).toBeUndefined();
  });
});

describe('one tab per Jira read (the chat card and the requirement view)', () => {
  // FAZ 8: `jira_focus` → `requirement_analysis` names the Jira panel by `conversationId`
  // alone; the chat card's "Panelde aç" names the read. Same issue and read: one tab.
  const requirementView: FocusSuggestion = {
    ...suggest('view', 'jira_viewer', { conversationId: 'c1' }, 50),
    view: 'requirement_analysis',
    companions: [{ panel: 'knowledge_sources', target: { conversationId: 'c1' } }],
  };
  const read = { id: 'read1', issueKey: 'DEMO-1', connectionId: 'jc1', conversationId: 'c1' };
  /** Moves `c1`'s focus (a later read) in the newest `jiraStore`. */
  let moveFocus: (next: { readId: string; issueKey: string }) => void = () => {};
  /** `c1`'s focus is `read1` of DEMO-1 unless given; `c9`'s is unknown. */
  function jiraStore(focus = { readId: 'read1', issueKey: 'DEMO-1' }): WorkspaceStoreApi {
    let current = focus;
    moveFocus = (next) => {
      current = next;
    };
    const store = createWorkspaceStore(undefined, {
      jiraFocus: (conversationId) => (conversationId === 'c1' ? current : null),
    });
    store.getState().enterScope('c1', { layout: store.getState().layout });
    return store;
  }
  const jiraTabs = (store: WorkspaceStoreApi) =>
    store.getState().layout.panels.filter((panel) => panel.kind === 'jira_viewer');

  it('the card brings the view’s `{conversationId}` tab forward instead of a second one', () => {
    const store = jiraStore();
    offer(store, requirementView);
    const shown = store.getState().layout.activePanelId;
    store.getState().openPanel({ kind: 'test_plan', target: { draftId: 'd1' } });
    expect(openJiraPanel(read, store)).toBe(shown);
    expect(jiraTabs(store)).toHaveLength(1);
    expect(store.getState().layout.activePanelId).toBe(shown);
    // The tab is fixed on the card's read: a later read of the issue does not move it, and the
    // view (focus on the later read) still finds the conversation's tab and opens no second one.
    expect(active(store)).toMatchObject({
      title: 'DEMO-1',
      target: { readId: 'read1', issueKey: 'DEMO-1', connectionId: 'jc1', conversationId: 'c1' },
    });
    moveFocus({ readId: 'read2', issueKey: 'DEMO-1' });
    store.getState().returnToAuto();
    offer(store, { ...requirementView, sourceSequence: 2 });
    expect(jiraTabs(store)).toHaveLength(1);
    expect(active(store)?.target.readId).toBe('read1');
  });

  it('the view reuses the tab the card opened (whatever the source)', () => {
    const store = jiraStore();
    const opened = openJiraPanel(read, store);
    store.getState().returnToAuto();
    offer(store, requirementView);
    expect(jiraTabs(store)).toHaveLength(1);
    expect(store.getState().layout.activePanelId).toBe(opened);
    // A target that names the read without the conversation is the same tab too.
    expect(store.getState().findPanel('jira_viewer', { readId: 'read1' })?.id).toBe(opened);
  });

  it('another read, another issue key or an unknown focus is not the same tab', () => {
    const store = jiraStore({ readId: 'read2', issueKey: 'DEMO-1' });
    offer(store, requirementView);
    expect(store.getState().findPanel('jira_viewer', { readId: 'read1' })).toBeUndefined();
    expect(
      store.getState().findPanel('jira_viewer', { readId: 'read2', issueKey: 'DEMO-2' }),
    ).toBeUndefined();
    expect(store.getState().findPanel('jira_viewer', { readId: 'read2' })).toBeDefined();
    openJiraPanel(read, store);
    expect(jiraTabs(store)).toHaveLength(2);

    const unknown = createWorkspaceStore();
    unknown.getState().enterScope('c1', { layout: unknown.getState().layout });
    unknown.getState().openPanel({ kind: 'jira_viewer', target: { conversationId: 'c1' } });
    // Nothing is guessed: without a known focus the two targets stay apart.
    expect(unknown.getState().findPanel('jira_viewer', { readId: 'read1' })).toBeUndefined();
    // An issue's latest read is not resolved either.
    const focused = jiraStore();
    offer(focused, requirementView);
    expect(
      focused.getState().findPanel('jira_viewer', { connectionId: 'jc1', issueKey: 'DEMO-1' }),
    ).toBeUndefined();
  });
});
