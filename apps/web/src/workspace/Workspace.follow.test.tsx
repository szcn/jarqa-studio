import { act, fireEvent, render, screen, within } from '@testing-library/react';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../ds';
import { t } from '../i18n';
import type { ActivityLine, FocusSuggestion } from '../viewmodel';
import { INTERACTION_IDLE_MS } from './follow';
import { useWorkspace } from './store';
import { WorkspaceSplit, type NarrowView } from './WorkspaceSplit';

/** What the view model says, set by each test; the hooks below read it. */
const model = vi.hoisted(() => ({
  suggestion: null as unknown,
  lines: [] as unknown[],
  listeners: new Set<() => void>(),
}));

vi.mock('../viewmodel', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    model.listeners.add(listener);
    return () => void model.listeners.delete(listener);
  };
  return {
    useFocusSuggestion: (scope: { conversationId: string | null }) => {
      const value = useSyncExternalStore(subscribe, () => model.suggestion);
      return scope.conversationId === null ? null : value;
    },
    useActivity: () => useSyncExternalStore(subscribe, () => model.lines),
    useActiveAgents: () => [],
    useOpenQuestionIds: () => [],
  };
});

// jsdom has no layout: the resizable split is drawn as plain boxes.
vi.mock('react-resizable-panels', () => ({
  Group: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Panel: ({ children, id }: { children: React.ReactNode; id: string }) => (
    <div data-pane={id}>{children}</div>
  ),
  Separator: () => <div role="separator" />,
  useGroupRef: () => ({ current: null }),
}));

// Panel bodies are not what is tested here: each kind draws a focusable stand-in.
vi.mock('./registry', async () => {
  const { lazy } = await import('react');
  const { Globe } = await import('lucide-react');
  const component = lazy(async () => ({
    default: ({ panel }: { panel: { kind: string; target: object } }) => (
      <div data-testid={`body-${panel.kind}`} data-target={JSON.stringify(panel.target)}>
        <button type="button">içerik</button>
      </div>
    ),
  }));
  const panelRegistry = new Proxy(
    {},
    {
      get: (_target, kind: string) => ({
        kind,
        icon: Globe,
        phase: 5,
        minWidth: 360,
        titleKey: `panels.${kind}.title`,
        bodyKey: `panels.${kind}.body`,
        component,
        targetKeys: [],
      }),
    },
  );
  return { panelRegistry, panelKinds: [] };
});

function suggest(
  kind: FocusSuggestion['kind'],
  panel: FocusSuggestion['panel'],
  target: FocusSuggestion['target'],
  priority: number,
  reason: string,
): FocusSuggestion {
  return { kind, panel, target, priority, reason, at: '', sourceSequence: 1 };
}
const login = suggest(
  'ui_step',
  'live_browser',
  { runId: 'r1', stepId: 's1' },
  60,
  'Tarayıcı adımı',
);
const apiStep = suggest(
  'api_step',
  'api_inspector',
  { runId: 'r1', stepId: 's2' },
  60,
  'API adımı',
);
const question = suggest('question', 'user_input_request', { questionId: 'q1' }, 100, 'Soru');

function say(suggestion: FocusSuggestion | null) {
  act(() => {
    model.suggestion = suggestion;
    for (const listener of [...model.listeners]) listener();
  });
}

function wide(matches: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

function App({ initialView = 'chat' as NarrowView }) {
  const [view, setView] = React.useState<NarrowView>(initialView);
  return (
    <TooltipProvider>
      <WorkspaceSplit
        store={useWorkspace}
        view={view}
        onViewChange={setView}
        onCloseLayer={() => setView('chat')}
      >
        <textarea aria-label="oluşturucu" />
      </WorkspaceSplit>
    </TooltipProvider>
  );
}

const selectedTab = () => screen.getByRole('tab', { selected: true });
const announcement = () => screen.getByTestId('follow-announcement').textContent;
const body = (kind: string) => screen.findByTestId(`body-${kind}`);

beforeEach(() => {
  model.suggestion = null;
  model.lines = [];
  useWorkspace.getState().reset();
  useWorkspace.getState().enterScope('c1', { layout: useWorkspace.getState().layout });
  wide(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('following on screen (>= 1024px)', () => {
  it('acceptance 3: automatic switches, pin holds through the API step, auto brings it back', async () => {
    render(<App />);
    say(login);
    expect(await body('live_browser')).not.toBeNull();
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    expect(screen.getByTestId('follow-mode').textContent).toContain(t('follow.mode.auto'));
    // Nothing is announced for what happens by itself.
    expect(announcement()).toBe('');

    fireEvent.click(screen.getByTestId('workspace-pin'));
    expect(screen.getByTestId('follow-mode').textContent).toContain(t('follow.mode.pinned'));
    expect(announcement()).toBe(t('follow.announce.pinned'));
    expect(screen.getByTestId('workspace-pin').getAttribute('aria-pressed')).toBe('true');

    say(apiStep);
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    expect(screen.queryByTestId('body-api_inspector')).toBeNull();
    expect(screen.getByTestId('follow-pill').textContent).toContain(
      t('follow.pending', { reason: 'API adımı' }),
    );
    // Pinned: the pill informs, it has no button that would replace the panel.
    expect(screen.queryByTestId('follow-show')).toBeNull();
    // The announcement is for mode changes only: a suggestion does not repeat it.
    expect(announcement()).toBe(t('follow.announce.pinned'));

    fireEvent.click(screen.getByTestId('follow-auto'));
    expect((await body('api_inspector')).getAttribute('data-target')).toBe(
      JSON.stringify(apiStep.target),
    );
    expect(selectedTab().textContent).toContain(t('panels.api_inspector.title'));
    expect(screen.getByTestId('follow-mode').textContent).toContain(t('follow.mode.auto'));
    expect(announcement()).toBe(t('follow.announce.auto'));
    expect(screen.queryByTestId('follow-pill')).toBeNull();
    expect(screen.queryByTestId('follow-auto')).toBeNull();
  });

  it('#441: in auto the bar says why the panel changed; by hand it says the panel is yours', async () => {
    render(<App />);
    say(login);
    await body('live_browser');
    expect(screen.getByTestId('follow-reason').textContent).toBe(
      t('follow.autoReason', { reason: 'Tarayıcı adımı' }),
    );
    say(apiStep);
    await body('api_inspector');
    expect(screen.getByTestId('follow-reason').textContent).toBe(
      t('follow.autoReason', { reason: 'API adımı' }),
    );
    fireEvent.click(screen.getByTestId('workspace-tab-live-browser'));
    expect(screen.queryByTestId('follow-reason')).toBeNull();
    expect(screen.getByTestId('follow-bar').textContent).toContain(t('follow.hint.manual'));
  });

  it('choosing a tab stops following; the pill offers what came meanwhile', async () => {
    render(<App />);
    say(login);
    say(apiStep);
    await body('api_inspector');
    fireEvent.click(screen.getByTestId('workspace-tab-live-browser'));
    expect(screen.getByTestId('follow-mode').textContent).toContain(t('follow.mode.manual'));
    expect(announcement()).toBe(t('follow.announce.manual'));

    say(suggest('api_step', 'api_inspector', { runId: 'r1', stepId: 's9' }, 60, 'Yeni API adımı'));
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    fireEvent.click(screen.getByTestId('follow-show'));
    expect(selectedTab().textContent).toContain(t('panels.api_inspector.title'));
    expect(screen.getByTestId('follow-mode').textContent).toContain(t('follow.mode.manual'));
  });

  it('a question does not replace a pinned panel: it is a call beside it', async () => {
    const card = document.createElement('div');
    card.dataset.questionId = 'q1';
    card.innerHTML = '<button type="button">yanıtla</button>';
    document.body.append(card);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    render(<App />);
    say(login);
    await body('live_browser');
    fireEvent.click(screen.getByTestId('workspace-pin'));
    say(question);
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    const call = screen.getByTestId('follow-question');
    expect(call.getAttribute('role')).toBe('status');
    expect(call.textContent).toContain(t('follow.question'));
    // The call replaces the pill: one thing says it.
    expect(screen.queryByTestId('follow-pill')).toBeNull();

    fireEvent.click(screen.getByTestId('follow-question-go'));
    expect(document.activeElement).toBe(card.querySelector('button'));
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    expect(useWorkspace.getState().follow.mode).toBe('pinned');
    card.remove();
  });

  it('G1: "Soruya git" of the call goes to the question’s CARD, not to the line left in the conversation', async () => {
    const line = document.createElement('div');
    line.dataset.testid = 'question-line';
    line.dataset.questionId = 'q1';
    line.innerHTML = '<button type="button">Soruya git</button>';
    const other = document.createElement('section');
    other.dataset.questionId = 'q0';
    other.innerHTML = '<textarea></textarea>';
    const card = document.createElement('section');
    card.dataset.questionId = 'q1';
    card.innerHTML = '<input type="password" />';
    document.body.append(line, other, card);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    render(<App />);
    say(login);
    await body('live_browser');
    fireEvent.click(screen.getByTestId('workspace-pin'));
    say(question);
    fireEvent.click(screen.getByTestId('follow-question-go'));
    expect(document.activeElement).toBe(card.querySelector('input'));
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    for (const node of [line, other, card]) node.remove();
  });

  it('G1: a question with no card in the conversation: "Soruya git" opens its panel, also over a pinned one', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    render(<App />);
    say(login);
    await body('live_browser');
    fireEvent.click(screen.getByTestId('workspace-pin'));
    say(question);
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    fireEvent.click(screen.getByTestId('follow-question-go'));
    // The person pressed it: the question's panel is in front, with the question as its target.
    const panel = await body('user_input_request');
    expect(JSON.parse(panel.getAttribute('data-target')!)).toMatchObject({ questionId: 'q1' });
    expect(selectedTab().textContent).toContain(t('panels.user_input_request.title'));
  });

  it('focus in the panel holds a change; it comes when focus leaves', async () => {
    render(<App />);
    say(login);
    const panel = await body('live_browser');
    act(() => within(panel).getByRole('button').focus());
    say(apiStep);
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    expect(screen.getByTestId('follow-pill')).not.toBeNull();
    // Focus was not taken away from where the user is.
    expect(document.activeElement).toBe(within(panel).getByRole('button'));

    act(() => screen.getByLabelText('oluşturucu').focus());
    expect(selectedTab().textContent).toContain(t('panels.api_inspector.title'));
  });

  it('an answered question does not hold the panel: the focus left with its button', async () => {
    vi.useFakeTimers();
    render(<App />);
    say(question);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const panel = screen.getByTestId('body-user_input_request');
    // "Gönder" has the focus; answering removes it, and no focusout is fired for that.
    const send = document.createElement('button');
    panel.append(send);
    act(() => send.focus());
    const summary = suggest('run_summary', 'run_summary', { runId: 'r1' }, 30, 'Özet');
    say(summary);
    expect(selectedTab().textContent).toContain(t('panels.user_input_request.title'));
    act(() => {
      const blur = vi.spyOn(send, 'blur');
      send.remove();
      expect(blur).not.toHaveBeenCalled();
    });
    // Nothing else happens on the page: the next look sees the focus is gone.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTERACTION_IDLE_MS + 100);
    });
    expect(selectedTab().textContent).toContain(t('panels.run_summary.title'));
    // And a new suggestion never waits for a focus that is gone.
    say(login);
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
  });

  it('focus on the panel itself (a click on its text) holds nothing; focus on a control does', async () => {
    render(<App />);
    say(question);
    const panel = await body('user_input_request');
    const container = panel.closest<HTMLElement>('[data-workspace-body]')!;
    container.tabIndex = -1;
    act(() => container.focus());
    expect(document.activeElement).toBe(container);
    say(suggest('run_summary', 'run_summary', { runId: 'r1' }, 30, 'Özet'));
    expect(selectedTab().textContent).toContain(t('panels.run_summary.title'));
    // A control in the panel is where the user is about to act: that holds.
    const summary = await body('run_summary');
    act(() => within(summary).getByRole('button').focus());
    say(login);
    expect(selectedTab().textContent).toContain(t('panels.run_summary.title'));
    expect(screen.getByTestId('follow-pill').getAttribute('data-reason')).toBe('busy');
  });

  it('typing holds a change until the user pauses, and the text is untouched', async () => {
    vi.useFakeTimers();
    render(<App />);
    say(login);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const composer = screen.getByLabelText<HTMLTextAreaElement>('oluşturucu');
    composer.focus();
    fireEvent.keyDown(composer, { key: 'a' });
    fireEvent.change(composer, { target: { value: 'a' } });
    say(apiStep);
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    expect(screen.getByTestId('follow-pill')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTERACTION_IDLE_MS + 100);
    });
    expect(selectedTab().textContent).toContain(t('panels.api_inspector.title'));
    expect(composer.value).toBe('a');
    expect(document.activeElement).toBe(composer);

    // Sending (plain Enter in the composer) ends the typing: what follows comes at once.
    fireEvent.keyDown(composer, { key: 'b' });
    fireEvent.keyDown(composer, { key: 'Enter' });
    say(login);
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
  });

  it('scrolling in the panel holds a change the same way', async () => {
    vi.useFakeTimers();
    render(<App />);
    say(login);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.wheel(screen.getByTestId('body-live_browser'));
    say(apiStep);
    expect(selectedTab().textContent).toContain(t('panels.live_browser.title'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INTERACTION_IDLE_MS + 100);
    });
    expect(selectedTab().textContent).toContain(t('panels.api_inspector.title'));
  });

  it('keyboard: pin, return to auto and enlarge have shortcuts', async () => {
    render(<App />);
    say(login);
    await body('live_browser');
    fireEvent.keyDown(window, { key: 'L', ctrlKey: true, shiftKey: true });
    expect(useWorkspace.getState().follow.mode).toBe('pinned');
    fireEvent.keyDown(window, { key: 'l', metaKey: true, shiftKey: true });
    expect(useWorkspace.getState().follow.mode).toBe('manual');
    fireEvent.keyDown(window, { key: 'K', ctrlKey: true, shiftKey: true });
    expect(useWorkspace.getState().follow.mode).toBe('auto');
    fireEvent.keyDown(window, { key: 'E', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('workspace').getAttribute('data-fullscreen')).toBe('true');
    // Without Shift these keys are not ours.
    fireEvent.keyDown(window, { key: 'l', ctrlKey: true });
    expect(useWorkspace.getState().follow.mode).toBe('auto');
  });

  it('an unknown panel is a text card: its kind is shown, never interpreted', async () => {
    const kind = '<img src=x onerror=alert(1)>';
    act(() =>
      useWorkspace.getState().enterScope('c1', {
        layout: useWorkspace.getState().layout,
        unknownPanels: [{ id: 'u1', kind }],
        issues: [{ id: 'i1', type: 'invalid_target', kind: 'live_browser' }],
      }),
    );
    act(() => useWorkspace.getState().setWorkspaceOpen(true));
    render(<App />);
    fireEvent.click(screen.getByTestId('workspace-tab-u1'));
    const card = screen.getByTestId('workspace-unknown');
    expect(card.textContent).toContain(t('workspace.unknownTitle'));
    expect(screen.getByTestId('workspace-unknown-kind').textContent).toBe(kind);
    expect(card.querySelector('img')).toBeNull();

    // The panel that was left out is told once and the note can be closed.
    const note = screen.getByTestId('workspace-issues');
    expect(note.textContent).toContain(t('workspace.issuesTitle', { count: 1 }));
    expect(note.textContent).toContain(
      t('workspace.issue.invalid_target', { kind: 'live_browser' }),
    );
    fireEvent.click(screen.getByTestId('workspace-issues-dismiss'));
    expect(screen.queryByTestId('workspace-issues')).toBeNull();

    fireEvent.click(within(card).getByRole('button', { name: t('workspace.unknownClose') }));
    expect(useWorkspace.getState().unknownPanels).toEqual([]);
  });

  it('the timeline is a collapsed line under the panel that opens and resizes by keyboard', async () => {
    const line: ActivityLine = {
      id: 'e1',
      at: '2026-12-19T10:00:00.000Z',
      agentId: 'web-tester',
      runId: 'r1',
      text: 'Giriş sayfasını açtı',
      tone: 'info',
    };
    model.lines = [line];
    render(<App />);
    say(login);
    await body('live_browser');
    const dock = screen.getByTestId('workspace-timeline');
    expect(dock.getAttribute('data-open')).toBe('false');
    expect(screen.getByTestId('timeline-latest').textContent).toContain('Giriş sayfasını açtı');

    fireEvent.click(screen.getByTestId('timeline-toggle'));
    expect(dock.getAttribute('data-open')).toBe('true');
    expect(useWorkspace.getState().timeline.open).toBe(true);
    const handle = screen.getByTestId('timeline-resize-handle');
    const before = useWorkspace.getState().timeline.size;
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(useWorkspace.getState().timeline.size).toBeGreaterThan(before);
    expect(handle.getAttribute('aria-valuenow')).toBe(
      String(useWorkspace.getState().timeline.size),
    );

    // Dragging: the height follows the pointer on screen, the store is written once, at the end.
    const writes: number[] = [];
    const stop = useWorkspace.subscribe((state, previous) => {
      if (state.timeline !== previous.timeline) writes.push(state.timeline.size);
    });
    const start = useWorkspace.getState().timeline.size;
    fireEvent.pointerDown(handle, { clientY: 500, pointerId: 1 });
    for (let y = 499; y >= 460; y -= 1) fireEvent.pointerMove(handle, { clientY: y, pointerId: 1 });
    expect(handle.getAttribute('aria-valuenow')).toBe(String(start + 40));
    expect(writes).toEqual([]);
    fireEvent.pointerUp(handle, { clientY: 460, pointerId: 1 });
    expect(writes).toEqual([start + 40]);
    stop();

    // The FAZ 4 timeline panel of the run is one click away; asking for it is a manual choice.
    fireEvent.click(screen.getByTestId('timeline-open-run'));
    expect(useWorkspace.getState().layout.panels.at(-1)).toMatchObject({
      kind: 'execution_timeline',
      target: { runId: 'r1' },
    });
    expect(useWorkspace.getState().follow.mode).toBe('manual');
  });
});

describe('narrow screens (< 1024px)', () => {
  beforeEach(() => wide(false));

  it('shows one view at a time, chosen with the view selector', async () => {
    render(<App />);
    say(login);
    const selector = screen.getByTestId('view-selector');
    expect(
      within(selector)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual([
      t('layout.view.chat'),
      // #441: the panel changed out of sight: a dot, and the reason for a screen reader.
      t('layout.view.panel') + t('layout.panelNewsReason', { reason: 'Tarayıcı adımı' }),
      t('layout.view.timeline'),
    ]);
    expect(within(screen.getByTestId('view-panel')).getByTestId('view-panel-news')).toBeTruthy();
    expect(screen.getByTestId('view-chat').getAttribute('aria-pressed')).toBe('true');
    // A suggestion prepared the panel but did not take the conversation off the screen.
    expect(screen.queryByTestId('workspace-layer')).toBeNull();

    fireEvent.click(screen.getByTestId('view-panel'));
    expect(await body('live_browser')).not.toBeNull();
    expect(screen.getByTestId('view-panel').getAttribute('aria-pressed')).toBe('true');
    // Seen: the dot is gone, and stays gone back in the conversation until the next change.
    expect(screen.queryByTestId('view-panel-news')).toBeNull();
    // The timeline is its own view here, not a dock under the panel.
    expect(screen.queryByTestId('workspace-timeline')).toBeNull();

    fireEvent.click(screen.getByTestId('view-timeline'));
    expect(screen.getByTestId('workspace-timeline').getAttribute('data-open')).toBe('true');
    expect(screen.queryByTestId('workspace')).toBeNull();

    fireEvent.click(screen.getByTestId('view-chat'));
    expect(screen.queryByTestId('workspace-layer')).toBeNull();
    expect(screen.queryByTestId('view-panel-news')).toBeNull();
    say(apiStep);
    expect(screen.getByTestId('view-panel-news')).toBeTruthy();
  });

  it('without a conversation there is no timeline view', () => {
    act(() => useWorkspace.getState().reset());
    render(<App initialView="timeline" />);
    expect(screen.queryByTestId('view-timeline')).toBeNull();
    expect(screen.getByTestId('view-chat').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('workspace-layer')).toBeNull();
  });
});
