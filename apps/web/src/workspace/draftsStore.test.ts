import { describe, expect, it } from 'vitest';
import { agentDraft, planDraft, selectionDraft, skillDraft } from '../test/definitions';
import {
  draftPanel,
  DRAFT_PANEL_KIND,
  latestDraft,
  openDraftPanel,
  openDraftPanels,
  openQuestionPanel,
  openRunPanel,
} from './draftsStore';
import { MAX_PANELS } from './layout';
import { createWorkspaceStore } from './store';

describe('opening workspace panels from the conversation', () => {
  it('opens each kind of draft in its own panel kind, titled after the draft', () => {
    const store = createWorkspaceStore();
    const drafts = [skillDraft(), agentDraft(), planDraft(), selectionDraft()];
    for (const draft of drafts) openDraftPanel(draft, { store });

    const { layout } = store.getState();
    expect(layout.mode).toBe('split');
    expect(layout.panels.map((panel) => [panel.kind, panel.target.draftId, panel.title])).toEqual([
      ['skill_editor', 'draft-skill', 'Örnek skill'],
      ['agent_editor', 'draft-agent', 'Örnek ajan'],
      ['test_plan', 'draft-plan', 'Örnek test planı'],
      ['task_selection', 'draft-selection', 'Örnek seçim'],
    ]);
    expect(layout.panels[0]!.target.conversationId).toBe('c1');
    expect(layout.activePanelId).toBe(layout.panels[3]!.id);
    expect(Object.keys(DRAFT_PANEL_KIND).sort()).toEqual(['agent', 'plan', 'selection', 'skill']);
  });

  it('focuses the open panel of a draft instead of opening a second one', () => {
    const store = createWorkspaceStore();
    const first = openDraftPanel(skillDraft(), { store });
    openDraftPanel(agentDraft(), { store });
    store.getState().setWorkspaceOpen(false);

    const again = openDraftPanel(skillDraft('draft-skill', { title: 'Yeni başlık' }), { store });

    const { layout } = store.getState();
    expect(again).toBe(first);
    expect(layout.panels).toHaveLength(2);
    expect(layout.activePanelId).toBe(first);
    expect(layout.mode).toBe('split');
    expect(layout.panels[0]!.title).toBe('Yeni başlık');
    expect(draftPanel(layout, 'draft-skill')?.id).toBe(first);
    expect(openDraftPanels(layout)).toEqual({
      'draft-skill': first,
      'draft-agent': 'agent-editor',
    });
  });

  it('opens a draft from an event payload: id and kind are enough', () => {
    const store = createWorkspaceStore();
    const id = openDraftPanel({ id: 'd9', kind: 'plan' }, { store });
    const panel = store.getState().layout.panels[0]!;
    expect(panel).toMatchObject({ id, kind: 'test_plan', target: { draftId: 'd9' } });
    expect(panel.title).toBeUndefined();
  });

  it('opens a run and a question once each', () => {
    const store = createWorkspaceStore();
    const run = openRunPanel('run-1', { store });
    const question = openQuestionPanel('q1', { store, title: 'Soru' });
    expect(openRunPanel('run-1', { store })).toBe(run);
    expect(openQuestionPanel('q1', { store })).toBe(question);
    expect(openRunPanel('run-2', { store })).not.toBe(run);

    expect(
      store.getState().layout.panels.map((panel) => [panel.kind, panel.target, panel.title]),
    ).toEqual([
      ['agent_activity', { runId: 'run-1' }, undefined],
      ['user_input_request', { questionId: 'q1' }, 'Soru'],
      ['agent_activity', { runId: 'run-2' }, undefined],
    ]);
  });

  it('answers null and changes nothing at the panel limit', () => {
    const store = createWorkspaceStore();
    for (let n = 0; n < MAX_PANELS; n += 1) openRunPanel(`run-${n}`, { store });
    const before = store.getState().layout;
    expect(openDraftPanel(skillDraft(), { store })).toBeNull();
    expect(store.getState().layout).toBe(before);
    // An open panel can still be brought forward.
    expect(openRunPanel('run-0', { store })).toBe(before.panels[0]!.id);
  });

  it('cuts a long title to the contract limit', () => {
    const store = createWorkspaceStore();
    openDraftPanel(skillDraft('d1', { title: 'a'.repeat(200) }), { store });
    expect(store.getState().layout.panels[0]!.title).toHaveLength(120);
  });
});

describe('latestDraft', () => {
  it('picks the newest draft of the kind that was not discarded', () => {
    const old = planDraft('p1', { updatedAt: '2026-12-19T08:00:00.000Z' });
    const newest = planDraft('p2', { updatedAt: '2026-12-19T09:00:00.000Z' });
    const gone = planDraft('p3', { updatedAt: '2026-12-19T10:00:00.000Z', status: 'discarded' });
    expect(latestDraft([old, newest, gone, skillDraft()], 'plan')?.id).toBe('p2');
    expect(latestDraft([skillDraft()], 'agent')).toBeNull();
  });
});
