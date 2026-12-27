import type { RunStep, TestRun, WorkspacePanel } from '@studio/contracts';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../../api/queries';
import { runKeys } from '../../../api/runQueries';
import { initialConnectionState } from '../../../connection/machine';
import { useConnection } from '../../../connection/monitor';
import { TooltipProvider } from '../../../ds';
import { t } from '../../../i18n';
import { apiError, fakeFetch, json } from '../../../test/fetch';
import {
  finishedRun,
  httpStep,
  runStep,
  testCase,
  testRun,
  testRunDetail,
} from '../../../test/runs';
import type { PanelDefinition } from '../../registry';
import { createWorkspaceStore, WorkspaceStoreContext } from '../../store';
import ExecutionTimelinePanel, {
  stepDestination,
  stepDuration,
  stepWindow,
  TIMELINE_WINDOW,
} from './ExecutionTimelinePanel';

let steps: RunStep[];
let run: TestRun;
let stepQueries: string[];
let stepsAnswer: (() => Response) | null;

// The panels do not read their definition; the registry (every panel of every line) stays out.
const DEFINITION = { kind: 'execution_timeline' } as PanelDefinition;

beforeEach(() => {
  steps = [];
  run = testRun();
  stepQueries = [];
  stepsAnswer = null;
  vi.stubGlobal(
    'fetch',
    fakeFetch((url) => {
      const parsed = new URL(url, 'http://studio.test');
      if (parsed.pathname === '/api/test-runs/run-1/steps') {
        stepQueries.push(parsed.search);
        if (stepsAnswer) return stepsAnswer();
        const caseId = parsed.searchParams.get('caseId');
        const items = caseId === null ? steps : steps.filter((step) => step.caseId === caseId);
        return json({ items, hasMore: false });
      }
      if (parsed.pathname === '/api/test-runs/run-1')
        return json(
          testRunDetail({
            run,
            cases: [testCase('case-1'), testCase('case-2', { index: 1, title: 'Hatalı parola' })],
          }),
        );
      return apiError(404, 'not_found');
    }),
  );
  queryClient.clear();
  useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

function mount(target: WorkspacePanel['target'] = { runId: 'run-1' }) {
  const store = createWorkspaceStore();
  const panel: WorkspacePanel = { id: 'p1', kind: 'execution_timeline', pinned: false, target };
  render(
    <TooltipProvider>
      <WorkspaceStoreContext value={store}>
        <ExecutionTimelinePanel panel={panel} definition={DEFINITION} />
      </WorkspaceStoreContext>
    </TooltipProvider>,
  );
  return { store, user: userEvent.setup() };
}

const rows = () => screen.getAllByTestId('timeline-step');
const stepsChanged = () =>
  act(() => queryClient.invalidateQueries({ queryKey: runKeys.stepLists('run-1') }));

/** jsdom lays nothing out: give the scroller a size and a position. */
function place(scrollTop: number, scrollHeight = 2000, clientHeight = 400) {
  const scroller = screen.getByTestId('timeline-scroller');
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: clientHeight });
  scroller.scrollTop = scrollTop;
  fireEvent.scroll(scroller);
  return scroller;
}

describe('stepDuration', () => {
  it('keeps short steps readable', () => {
    expect(stepDuration(0)).toBe('0 ms');
    expect(stepDuration(840)).toBe('840 ms');
    expect(stepDuration(1240)).toBe('1,2 sn');
    expect(stepDuration(65_000)).toBe('1 dk 5 sn');
  });
});

describe('stepDestination', () => {
  it('opens the evidence of a step that left some', () => {
    expect(stepDestination(runStep('s1', { evidenceIds: ['ev-1', 'ev-2'] }))).toEqual({
      kind: 'evidence_viewer',
      target: { runId: 'run-1', evidenceId: 'ev-1', stepId: 's1' },
    });
  });

  it("opens the test's assertions for a step that checked something", () => {
    expect(
      stepDestination(runStep('s1', { kind: 'assertion', action: null, evidenceIds: ['ev-1'] })),
    ).toEqual({ kind: 'test_matrix', target: { runId: 'run-1', caseId: 'case-1' } });
  });

  it("falls back to the test's assertions, and to nothing outside a test", () => {
    expect(stepDestination(runStep('s1'))?.kind).toBe('test_matrix');
    expect(stepDestination(runStep('s1', { caseId: null }))).toBeNull();
    expect(
      stepDestination(runStep('s1', { kind: 'assertion', caseId: null, evidenceIds: ['ev-9'] }))
        ?.kind,
    ).toBe('evidence_viewer');
  });
});

describe('execution timeline panel', () => {
  it('lists the steps with status, kind, tool, agent, duration and technical error', async () => {
    steps = [
      runStep('s1', { index: 0 }),
      httpStep('s2', { index: 1, durationMs: 2300 }),
      runStep('s3', {
        index: 2,
        title: 'Kaydet düğmesine tıkla',
        status: 'failed',
        error: 'Öğe bulunamadı: Kaydet',
        brittle: true,
      }),
      runStep('s4', { index: 3, status: 'running', finishedAt: null, durationMs: null }),
    ];
    mount();

    await screen.findByTestId('execution-timeline');
    const [first, second, third, fourth] = rows();
    expect(rows()).toHaveLength(4);
    expect(screen.getByTestId('timeline-count').textContent).toBe(
      t('timeline.stepCount', { count: 4 }),
    );

    expect(first!.getAttribute('data-status')).toBe('succeeded');
    expect(within(first!).getByText('Giriş düğmesine tıkla')).toBeTruthy();
    expect(within(first!).getByText(t('timeline.stepStatus.succeeded'))).toBeTruthy();
    expect(within(first!).getByText(t('timeline.stepKind.browser'))).toBeTruthy();
    expect(within(first!).getByText('browser.act')).toBeTruthy();
    expect(within(first!).getByText('ornek-ui-ajani')).toBeTruthy();
    expect(within(first!).getByTestId('timeline-step-duration').textContent).toContain('840 ms');
    expect(within(first!).getByText(/Geçerli bilgilerle giriş/)).toBeTruthy();
    expect(within(first!).queryByTestId('timeline-step-error')).toBeNull();

    expect(within(second!).getByText('http.request')).toBeTruthy();
    expect(within(second!).getByTestId('timeline-step-duration').textContent).toContain('2,3 sn');

    // A failed step is a technical failure, worded and toned apart from a product defect.
    expect(within(third!).getByText(t('timeline.stepStatus.failed'))).toBeTruthy();
    expect(within(third!).getByTestId('timeline-step-error').textContent).toBe(
      t('timeline.technicalError', { message: 'Öğe bulunamadı: Kaydet' }),
    );
    expect(within(third!).getByText(t('timeline.brittle'))).toBeTruthy();

    expect(within(fourth!).getByText(t('timeline.stepStatus.running'))).toBeTruthy();
    expect(within(fourth!).queryByTestId('timeline-step-duration')).toBeNull();
  });

  it("reads only one test's steps when the panel targets a test", async () => {
    steps = [
      runStep('s1', { index: 0 }),
      runStep('s2', { index: 1, caseId: 'case-2', title: 'Yanlış parola yaz' }),
    ];
    mount({ runId: 'run-1', caseId: 'case-2' });

    await screen.findByTestId('execution-timeline');
    expect(rows()).toHaveLength(1);
    expect(screen.getByText('Yanlış parola yaz')).toBeTruthy();
    expect(stepQueries.every((query) => query.includes('caseId=case-2'))).toBe(true);
    expect(screen.getByTestId('timeline-case-filter').textContent).toContain('Hatalı parola');
  });

  it("opens a step's evidence next to the timeline; other evidence reuses that one tab", async () => {
    steps = [httpStep('s1', { evidenceIds: ['ev-http', 'ev-shot'] })];
    const { store, user } = mount();
    await screen.findByTestId('execution-timeline');

    const openStep = screen.getByTestId('timeline-step-open');
    expect(openStep.getAttribute('data-opens')).toBe('evidence_viewer');
    await user.click(openStep);

    const [panel] = store.getState().layout.panels;
    expect(panel).toMatchObject({
      kind: 'evidence_viewer',
      target: { runId: 'run-1', evidenceId: 'ev-http', stepId: 's1' },
    });
    expect(store.getState().layout.activePanelId).toBe(panel!.id);

    await user.click(openStep);
    expect(store.getState().layout.panels).toHaveLength(1);

    // The other pieces of evidence and the test's assertions have their own buttons. One tab
    // per kind (`runs/workspace.ts`): the evidence tab is pointed at the other piece.
    await user.click(screen.getByRole('button', { name: t('timeline.evidenceNumber', { n: 2 }) }));
    await user.click(screen.getByRole('button', { name: t('timeline.openAssertions') }));
    expect(store.getState().layout.panels).toMatchObject([
      { id: panel!.id, kind: 'evidence_viewer', target: { runId: 'run-1', evidenceId: 'ev-shot' } },
      { kind: 'test_matrix', target: { runId: 'run-1', caseId: 'case-1' } },
    ]);
    expect(store.getState().layout.activePanelId).toBe(store.getState().layout.panels[1]!.id);
  });

  it("opens the test's assertions from a step that checked something", async () => {
    steps = [
      runStep('s1', { kind: 'assertion', tool: 'ui.assert', action: null, evidenceIds: ['ev-1'] }),
    ];
    const { store, user } = mount();
    await screen.findByTestId('execution-timeline');

    await user.click(screen.getByTestId('timeline-step-open'));
    expect(store.getState().layout.panels[0]).toMatchObject({
      kind: 'test_matrix',
      target: { runId: 'run-1', caseId: 'case-1' },
    });
    expect(
      screen.getByRole('button', { name: t('timeline.evidenceNumber', { n: 1 }) }),
    ).toBeTruthy();
  });

  it('a step with no evidence and no test is not a button', async () => {
    steps = [runStep('s1', { caseId: null, kind: 'control', tool: 'run.start', action: null })];
    mount();
    await screen.findByTestId('execution-timeline');

    expect(screen.queryByTestId('timeline-step-open')).toBeNull();
    expect(within(rows()[0]!).queryAllByRole('button')).toEqual([]);
    expect(within(rows()[0]!).getByText(new RegExp(t('timeline.outsideCase')))).toBeTruthy();
  });

  it('stays at the end while the run works, and holds still once the reader scrolls up', async () => {
    steps = [runStep('s1', { index: 0 })];
    mount();
    await screen.findByTestId('execution-timeline');
    const scroller = screen.getByTestId('timeline-scroller');
    expect(scroller.getAttribute('data-pinned')).toBe('true');
    expect(screen.queryByTestId('timeline-follow')).toBeNull();

    // At the end: a new step keeps the view at the end.
    place(1600);
    steps = [...steps, runStep('s2', { index: 1 })];
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2100 });
    await stepsChanged();
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(scroller.scrollTop).toBe(2100);

    // Scrolled up: the view is left alone and what arrives is counted.
    place(300, 2100);
    expect(scroller.getAttribute('data-pinned')).toBe('false');
    steps = [...steps, runStep('s3', { index: 2 }), runStep('s4', { index: 3 })];
    await stepsChanged();
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(scroller.scrollTop).toBe(300);
    const follow = screen.getByTestId('timeline-follow');
    expect(follow.textContent).toBe(t('timeline.followNew', { count: 2 }));

    fireEvent.click(follow);
    expect(scroller.scrollTop).toBe(2100);
    expect(scroller.getAttribute('data-pinned')).toBe('true');
    expect(screen.queryByTestId('timeline-follow')).toBeNull();
  });

  it('opens a finished run at its first step and offers nothing to follow', async () => {
    run = finishedRun();
    steps = [runStep('s1', { index: 0 }), runStep('s2', { index: 1 })];
    mount();
    await screen.findByTestId('execution-timeline');

    expect(screen.getByTestId('timeline-scroller').getAttribute('data-pinned')).toBe('false');
    expect(screen.queryByTestId('timeline-follow')).toBeNull();
  });

  it('marks the step the panel was opened for', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    steps = [runStep('s1', { index: 0 }), runStep('s2', { index: 1 })];
    mount({ runId: 'run-1', stepId: 's2' });
    await screen.findByTestId('execution-timeline');

    expect(rows()[1]!.getAttribute('aria-current')).toBe('step');
    expect(rows()[0]!.getAttribute('aria-current')).toBeNull();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('says so when there are no steps yet, without a target, and when the read fails', async () => {
    mount();
    expect(await screen.findByTestId('timeline-empty')).toBeTruthy();
  });

  it('says it is bound to no run without a target', () => {
    mount({});
    expect(screen.getByText(t('timeline.noRun'))).toBeTruthy();
  });

  it('offers a retry when the steps cannot be read', async () => {
    stepsAnswer = () => apiError(500, 'internal');
    const { user } = mount();
    const retry = await screen.findByRole('button', { name: t('errors.tryAgain') });

    stepsAnswer = null;
    steps = [runStep('s1')];
    await user.click(retry);
    await waitFor(() => expect(rows()).toHaveLength(1));
  });
});

describe('long timelines', () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => runStep(`s${index}`, { index }));

  it('windows the list: the end of a working run, the start of a finished one, the target inside', () => {
    expect(stepWindow(50, { live: true, limit: 120 })).toEqual({ from: 0, to: 50 });
    expect(stepWindow(400, { live: true, limit: 120 })).toEqual({ from: 280, to: 400 });
    expect(stepWindow(400, { live: false, limit: 120 })).toEqual({ from: 0, to: 120 });
    expect(stepWindow(400, { live: false, limit: 240 })).toEqual({ from: 0, to: 240 });
    expect(stepWindow(400, { live: false, limit: 120, targetIndex: 300 })).toEqual({
      from: 0,
      to: 311,
    });
    expect(stepWindow(400, { live: true, limit: 120, targetIndex: 100 })).toEqual({
      from: 90,
      to: 400,
    });
  });

  it('draws only the newest window of a working run and older steps when asked', async () => {
    steps = many(400);
    const { user } = mount();
    await waitFor(() => expect(rows()).toHaveLength(TIMELINE_WINDOW));
    expect(rows()[0]!.getAttribute('data-step-id')).toBe('s280');
    expect(rows().at(-1)!.getAttribute('data-step-id')).toBe('s399');
    // The count is of the whole run, not of what is drawn.
    expect(screen.getByTestId('timeline-count').textContent).toContain('400');
    expect(screen.getByTestId('timeline-hidden-before').textContent).toBe(
      t('context.timeline.hiddenBefore', { count: 280 }),
    );

    await user.click(screen.getByTestId('timeline-older'));
    expect(rows()).toHaveLength(TIMELINE_WINDOW * 2);
    expect(rows()[0]!.getAttribute('data-step-id')).toBe('s160');

    // New steps slide the window; the page does not grow with the run.
    steps = many(420);
    await stepsChanged();
    await waitFor(() => expect(rows().at(-1)!.getAttribute('data-step-id')).toBe('s419'));
    expect(rows()).toHaveLength(TIMELINE_WINDOW * 2);
  });

  it('starts a finished run at its first steps and keeps a targeted step in the page', async () => {
    run = finishedRun();
    steps = many(300);
    const { user } = mount({ runId: 'run-1', stepId: 's250' });
    await waitFor(() => expect(rows()[0]!.getAttribute('data-step-id')).toBe('s0'));
    expect(rows()).toHaveLength(261);
    expect(screen.getByTestId('timeline-hidden-after').textContent).toBe(
      t('context.timeline.hiddenAfter', { count: 39 }),
    );
    expect(
      rows()
        .find((row) => row.getAttribute('aria-current') === 'step')!
        .getAttribute('data-step-id'),
    ).toBe('s250');
    await user.click(screen.getByTestId('timeline-newer'));
    expect(rows()).toHaveLength(300);
    expect(screen.queryByTestId('timeline-newer')).toBeNull();
  });
});
