import { DEFAULT_WORKSPACE_LAYOUT, WorkspaceLayout } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { MAX_PANELS } from './layout';
import {
  checkPanelTarget,
  PANEL_TARGETS,
  parseLayoutDefinition,
  UNKNOWN_KIND_MAX,
  UNKNOWN_PANELS_MAX,
} from './panelSpec';
import { panelKinds, panelRegistry } from './registry';
import { createWorkspaceStore } from './store';

const frame = { ...DEFAULT_WORKSPACE_LAYOUT, mode: 'split' as const };

describe('panel target rules', () => {
  it('has a rule for every registered kind, and the registry carries it', () => {
    expect(Object.keys(PANEL_TARGETS).sort()).toEqual([...panelKinds].sort());
    for (const kind of panelKinds) {
      expect(panelRegistry[kind].targetKeys).toBe(PANEL_TARGETS[kind].allowed);
      // What an automatic panel must name is something the kind can show.
      for (const key of PANEL_TARGETS[kind].anyOf) {
        expect(PANEL_TARGETS[kind].allowed).toContain(key);
      }
    }
  });

  it('accepts only the references a kind can show', () => {
    expect(checkPanelTarget('live_browser', { runId: 'run-1', stepId: 's1' })).toEqual({
      ok: true,
      kind: 'live_browser',
      target: { runId: 'run-1', stepId: 's1' },
    });
    expect(checkPanelTarget('live_browser', {})).toMatchObject({ ok: true });
    // A draft is not something a browser panel shows; a run is not something an editor shows.
    expect(checkPanelTarget('live_browser', { draftId: 'd1' })).toEqual({
      ok: false,
      problem: 'invalid_target',
    });
    expect(checkPanelTarget('skill_editor', { runId: 'run-1' })).toMatchObject({ ok: false });
    // An assertion is what the failure panel opens on, and nothing else shows one.
    expect(
      checkPanelTarget('failure_analysis', { runId: 'run-1', assertionId: 'as-1' }),
    ).toMatchObject({ ok: true, target: { assertionId: 'as-1' } });
    expect(checkPanelTarget('live_browser', { runId: 'run-1', assertionId: 'as-1' })).toMatchObject(
      { ok: false },
    );
  });

  it('lets the Jira panel name a read, an issue of a connection, a run or a conversation', () => {
    expect(checkPanelTarget('jira_viewer', { readId: 'read-1' }, { strict: true })).toMatchObject({
      ok: true,
    });
    expect(
      checkPanelTarget('jira_viewer', { connectionId: 'c1', issueKey: 'DEMO-1' }, { strict: true }),
    ).toEqual({
      ok: true,
      kind: 'jira_viewer',
      target: { connectionId: 'c1', issueKey: 'DEMO-1' },
    });
    // A connection alone names no issue; an automatic panel must say what it shows.
    expect(checkPanelTarget('jira_viewer', { connectionId: 'c1' }, { strict: true })).toEqual({
      ok: false,
      problem: 'missing_reference',
    });
    // The key has Jira's own form: no address, no markup, no lower case.
    for (const issueKey of ['demo-1', 'https://evil.example.test/browse/DEMO-1', '<b>DEMO-1</b>']) {
      expect(checkPanelTarget('jira_viewer', { issueKey })).toEqual({
        ok: false,
        problem: 'invalid_target',
      });
    }
    // No other panel takes a Jira reference.
    expect(checkPanelTarget('test_plan', { readId: 'read-1' })).toMatchObject({ ok: false });
  });

  it.each([
    ['content instead of an id', { runId: 'run-1', html: '<img src=x onerror=alert(1)>' }],
    ['an empty id', { runId: '' }],
    ['an id that is too long', { runId: 'x'.repeat(129) }],
    ['a non-string id', { runId: 7 }],
    ['an object as id', { runId: { $ref: 'run-1' } }],
    ['a target that is no object', 'run-1'],
  ])('refuses %s', (_name, target) => {
    expect(checkPanelTarget('live_browser', target)).toEqual({
      ok: false,
      problem: 'invalid_target',
    });
  });

  it('refuses a kind that is not registered, whatever it is called', () => {
    for (const kind of ['html_widget', 'constructor', '__proto__', 'toString', '', 7, null]) {
      expect(checkPanelTarget(kind, {})).toEqual({ ok: false, problem: 'unknown_kind' });
    }
  });

  it('strict: a panel nobody typed must name what it shows', () => {
    expect(checkPanelTarget('live_browser', {}, { strict: true })).toEqual({
      ok: false,
      problem: 'missing_reference',
    });
    expect(
      checkPanelTarget('live_browser', { conversationId: 'c1' }, { strict: true }),
    ).toMatchObject({ ok: false, problem: 'missing_reference' });
    expect(checkPanelTarget('api_inspector', { evidenceId: 'e1' }, { strict: true })).toMatchObject(
      { ok: true },
    );
    expect(
      checkPanelTarget(
        'user_input_request',
        { questionId: 'q1', conversationId: 'c1', runId: 'r1' },
        { strict: true },
      ),
    ).toMatchObject({ ok: true });
  });

  it('takes the targets the Workspace Agent names for the FAZ 8 views (#363)', () => {
    const ok: Array<[Parameters<typeof checkPanelTarget>[0], Record<string, string>]> = [
      ['workflow_graph', { graphId: 'g1' }],
      ['workflow_graph', { compositionId: 'comp-1' }],
      ['skill_editor', { compositionId: 'comp-1' }],
      ['multi_agent', { graphId: 'g1' }],
      ['multi_agent', { graphId: 'g1', graphTaskId: 'req-analysis' }],
      ['failure_analysis', { runId: 'r1' }],
      ['failure_analysis', { runId: 'r1', caseId: 'c1', assertionId: 'a1' }],
      ['review_findings', { reviewId: 'rv1' }],
      ['review_findings', { runId: 'r1' }],
    ];
    for (const [kind, target] of ok)
      expect(
        checkPanelTarget(kind, target, { strict: true }),
        `${kind} ${JSON.stringify(target)}`,
      ).toEqual({ ok: true, kind, target });
    // A task alone, or a composition where only graphs are drawn, names nothing to show.
    expect(
      checkPanelTarget('multi_agent', { graphTaskId: 'req-analysis' }, { strict: true }),
    ).toMatchObject({ ok: false, problem: 'missing_reference' });
    expect(checkPanelTarget('multi_agent', { compositionId: 'comp-1' })).toMatchObject({
      ok: false,
    });
    expect(checkPanelTarget('review_findings', { caseId: 'c1' }, { strict: true })).toMatchObject({
      ok: false,
      problem: 'missing_reference',
    });
  });
});

describe('layout definition', () => {
  it('keeps valid panels, leaves out a panel with an invalid target and reports it', () => {
    const definition = parseLayoutDefinition({
      ...frame,
      activePanelId: 'bad',
      panels: [
        { id: 'ok', kind: 'live_browser', target: { runId: 'run-1' } },
        { id: 'bad', kind: 'live_browser', target: { draftId: 'd1' } },
        { id: 'worse', kind: 'test_plan', target: { draftId: 'd1', script: 'alert(1)' } },
      ],
    });
    expect(definition?.layout.panels).toEqual([
      { id: 'ok', kind: 'live_browser', pinned: false, target: { runId: 'run-1' } },
    ]);
    // The reference to the panel that was left out is repaired, not left dangling.
    expect(definition?.layout.activePanelId).toBe('ok');
    expect(definition?.issues.map((issue) => [issue.type, issue.kind])).toEqual([
      ['invalid_target', 'live_browser'],
      ['invalid_target', 'test_plan'],
    ]);
    expect(WorkspaceLayout.safeParse(definition?.layout).success).toBe(true);
  });

  it('turns a kind this build does not know into an unknown panel, never into a panel', () => {
    const markup = '<img src=x onerror=alert(1)>';
    const definition = parseLayoutDefinition({
      ...frame,
      activePanelId: 'future',
      panels: [
        { id: 'future', kind: 'smart_screen', title: 'Akıllı ekran', target: { runId: 'r' } },
        { id: 'evil', kind: markup, target: {} },
        { id: 'long', kind: 'k'.repeat(500) },
        { id: 'plan', kind: 'test_plan' },
      ],
    });
    expect(definition?.layout.panels.map((panel) => panel.id)).toEqual(['plan']);
    expect(definition?.layout.activePanelId).toBe('plan');
    expect(definition?.unknownPanels).toEqual([
      { id: 'future', kind: 'smart_screen', title: 'Akıllı ekran' },
      { id: 'evil', kind: markup },
      { id: 'long', kind: 'k'.repeat(UNKNOWN_KIND_MAX) },
    ]);
    expect(definition?.issues).toEqual([]);
  });

  it('bounds what a definition can bring: panels, unknown panels, duplicate ids', () => {
    const definition = parseLayoutDefinition({
      ...frame,
      panels: [
        ...Array.from({ length: MAX_PANELS + 2 }, (_, i) => ({ id: `p${i}`, kind: 'test_plan' })),
        { id: 'p0', kind: 'live_browser' },
        ...Array.from({ length: UNKNOWN_PANELS_MAX + 3 }, (_, i) => ({ id: `u${i}`, kind: 'x' })),
        'not a panel',
        { id: '', kind: 'test_plan' },
        { id: 'nokind' },
      ],
    });
    expect(definition?.layout.panels).toHaveLength(MAX_PANELS);
    expect(definition?.unknownPanels).toHaveLength(UNKNOWN_PANELS_MAX);
    expect(definition?.issues.map((issue) => issue.type)).toEqual([
      'limit',
      'limit',
      'invalid_panel',
      'invalid_panel',
      'invalid_panel',
    ]);
  });

  it.each([
    ['null', null],
    ['no panel list', { ...frame, panels: 'x' }],
    ['another version', { ...frame, version: 2 }],
    ['an unknown mode', { ...frame, mode: 'grid' }],
    ['a size out of bounds', { ...frame, chatSize: 95 }],
  ])('is no layout at all for %s', (_name, raw) => {
    expect(parseLayoutDefinition(raw)).toBeUndefined();
  });

  it('the store opens what is valid, tells what it left out, and resets on a non-layout', () => {
    const store = createWorkspaceStore();
    store.getState().hydrate({
      ...frame,
      panels: [
        { id: 'ok', kind: 'test_plan', target: { draftId: 'd1' } },
        { id: 'bad', kind: 'test_plan', target: { runId: 'r1' } },
        { id: 'new', kind: 'not_yet' },
      ],
    });
    expect(store.getState().layout.panels.map((panel) => panel.id)).toEqual(['ok']);
    expect(store.getState().issues).toHaveLength(1);
    expect(store.getState().unknownPanels).toEqual([{ id: 'new', kind: 'not_yet' }]);
    store.getState().dismissIssues();
    expect(store.getState().issues).toEqual([]);

    store.getState().hydrate({ nonsense: true });
    expect(store.getState().layout).toEqual(DEFAULT_WORKSPACE_LAYOUT);
    expect(store.getState().unknownPanels).toEqual([]);
  });

  it('the typed opener refuses a target the kind cannot show', () => {
    const store = createWorkspaceStore();
    expect(store.getState().openPanel({ kind: 'live_browser', target: { runId: 'r1' } })).toBe(
      'live-browser',
    );
    // @ts-expect-error a draft is not a reference of `live_browser`
    expect(store.getState().openPanel({ kind: 'live_browser', target: { draftId: 'd' } })).toBe(
      null,
    );
    expect(store.getState().layout.panels).toHaveLength(1);
  });
});
