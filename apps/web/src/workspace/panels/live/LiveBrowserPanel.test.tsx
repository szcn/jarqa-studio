import type { RunState, WorkspacePanel } from '@studio/contracts';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../../api/queries';
import { runKeys } from '../../../api/runQueries';
import { initialConnectionState } from '../../../connection/machine';
import { connectionMonitor, useConnection, type RunFrame } from '../../../connection/monitor';
import { t } from '../../../i18n';
import { formatTime } from '../../../lib/format';
import { apiError, fakeFetch, json } from '../../../test/fetch';
import { frameResponse, liveFrame, runAt, testRun, testRunDetail } from '../../../test/runs';
import type { PanelDefinition } from '../../registry';
import LiveBrowserPanel from './LiveBrowserPanel';

let frame: () => Response;
let frameReads: number;
let hasFrame: boolean;
let runState: RunState;
let browserOpen: boolean;
let listeners: Set<(frame: RunFrame) => void>;
let created: string[];
let revoked: string[];

const detail = () =>
  testRunDetail({
    run: testRun('run-1', { state: runState }),
    frame: hasFrame
      ? liveFrame(1, { url: 'http://127.0.0.1:8896/login', title: 'Giriş — Pazar', browserOpen })
      : null,
  });

// The panels do not read their definition; the registry (every panel of every line) stays out.
const DEFINITION = { kind: 'live_browser' } as PanelDefinition;

beforeEach(() => {
  // Only the clock is faked (the frame's age); timers and promises run for real.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(runAt(3)));
  frame = () => frameResponse(1);
  frameReads = 0;
  hasFrame = true;
  browserOpen = true;
  runState = 'running';
  listeners = new Set();
  created = [];
  revoked = [];
  vi.stubGlobal(
    'fetch',
    fakeFetch((url) => {
      const path = new URL(url, 'http://studio.test').pathname;
      if (path === '/api/test-runs/run-1/frame') {
        frameReads += 1;
        return frame();
      }
      if (path === '/api/test-runs/run-1') return json(detail());
      return apiError(404, 'not_found');
    }),
  );
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:kare-${created.length + 1}`;
    created.push(url);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void revoked.push(url));
  vi.spyOn(connectionMonitor, 'onFrame').mockImplementation((listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  });
  queryClient.clear();
  useConnection.setState({ ...initialConnectionState, health: 'ok', socket: 'open' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

function mount(target: WorkspacePanel['target'] = { runId: 'run-1' }) {
  const panel: WorkspacePanel = { id: 'p1', kind: 'live_browser', pinned: false, target };
  const view = render(<LiveBrowserPanel panel={panel} definition={DEFINITION} />);
  return { ...view, user: userEvent.setup() };
}

const image = () => screen.queryByTestId('live-frame') as HTMLImageElement | null;
const root = () => screen.getByTestId('live-browser');

describe('live browser panel', () => {
  it('draws the real frame as live, with its age, time, address and title', async () => {
    mount();

    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'));
    await waitFor(() => expect(root().getAttribute('data-live')).toBe('true'));
    expect(screen.getByTestId('live-state').textContent).toBe(t('live.live'));
    const time = screen.getByTestId('live-frame-time').textContent ?? '';
    expect(time).toContain(t('live.age', { seconds: 2 }));
    expect(time).toContain(t('live.capturedAt', { time: formatTime(new Date(runAt(1))) }));
    expect(screen.getByTestId('live-url').textContent).toBe('http://127.0.0.1:8896/login');
    expect(screen.getByTestId('live-title').textContent).toBe('Giriş — Pazar');
    expect(image()?.className).not.toContain('opacity-50');
    expect(screen.queryByTestId('live-last-frame')).toBeNull();
  });

  it('does not call the last frame of a closed browser live, and says the browser is closed', async () => {
    browserOpen = false;
    mount();
    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'));
    // The run itself is still working; only its browser is closed.
    await waitFor(() => expect(root().getAttribute('data-stale-reason')).toBe('browser_closed'));
    expect(root().getAttribute('data-live')).toBe('false');
    expect(screen.getByTestId('live-state').textContent).toBe(t('live.notLive'));
    expect(screen.getByTestId('live-stale').textContent).toBe(t('live.stale.browser_closed'));
    expect(screen.getByTestId('live-last-frame')).toBeTruthy();
    expect(image()?.className).toContain('opacity-50');
  });

  it('turns "not live" when the browser closes and live again when the agent reopens it', async () => {
    mount();
    await waitFor(() => expect(root().getAttribute('data-live')).toBe('true'));
    const notice = (sequence: number, open: boolean) =>
      act(() => {
        for (const listener of listeners)
          listener({
            runId: 'run-1',
            sequence,
            capturedAt: runAt(sequence),
            url: 'http://127.0.0.1:8896/login',
            title: 'Giriş — Pazar',
            sensitive: false,
            browserOpen: open,
          });
      });

    notice(1, false);
    await waitFor(() => expect(root().getAttribute('data-stale-reason')).toBe('browser_closed'));
    expect(screen.getByTestId('live-state').textContent).toBe(t('live.notLive'));

    // A new browser session: the run's frame sequence continues, the picture moves on.
    frame = () => frameResponse(2);
    notice(2, true);
    await waitFor(() => expect(root().getAttribute('data-sequence')).toBe('2'));
    expect(root().getAttribute('data-live')).toBe('true');
    expect(screen.getByTestId('live-state').textContent).toBe(t('live.live'));
  });

  it('never shows an old frame as live once the event channel closes', async () => {
    mount();
    await waitFor(() => expect(root().getAttribute('data-live')).toBe('true'));

    act(() => useConnection.setState({ socket: 'closed' }));

    expect(root().getAttribute('data-live')).toBe('false');
    expect(screen.getByTestId('live-state').textContent).toBe(t('live.notLive'));
    expect(screen.getByTestId('live-stale').textContent).toBe(t('live.stale.disconnected'));
    expect(screen.getByTestId('live-last-frame').textContent).toBe(
      t('live.lastFrame', { time: formatTime(new Date(runAt(1))) }),
    );
    expect(image()?.className).toContain('opacity-50');
    expect(screen.getByTestId('live-frame-time').textContent).not.toContain('sn önce');
  });

  it('shows the last frame, not a live one, after the run ended', async () => {
    runState = 'completed';
    mount();

    await waitFor(() => expect(root().getAttribute('data-stale-reason')).toBe('ended'));
    expect(screen.getByTestId('live-state').textContent).toBe(t('live.notLive'));
    expect(screen.getByTestId('live-stale').textContent).toBe(t('live.stale.ended'));
    expect(screen.getByTestId('live-last-frame')).toBeTruthy();
  });

  it('reads the final frame again when the run ends', async () => {
    mount();
    await waitFor(() => expect(root().getAttribute('data-live')).toBe('true'));

    runState = 'completed';
    frame = () => frameResponse(2);
    await act(() => queryClient.invalidateQueries({ queryKey: runKeys.detail('run-1') }));

    await waitFor(() => expect(root().getAttribute('data-sequence')).toBe('2'));
    expect(root().getAttribute('data-stale-reason')).toBe('ended');
    expect(revoked).toEqual(['blob:kare-1']);
  });

  it('keeps an old frame of a working run live and notes that the picture has not changed', async () => {
    mount();
    await waitFor(() => expect(root().getAttribute('data-live')).toBe('true'));
    expect(screen.getByTestId('live-stale').textContent).toBe('');

    vi.setSystemTime(new Date(runAt(30)));
    await waitFor(() => expect(root().getAttribute('data-quiet')).toBe('true'), {
      timeout: 2500,
    });
    expect(root().getAttribute('data-live')).toBe('true');
    expect(root().hasAttribute('data-stale-reason')).toBe(false);
    expect(screen.getByTestId('live-state').textContent).toBe(t('live.live'));
    expect(screen.getByTestId('live-stale').textContent).toBe(
      t('live.unchanged', { time: formatTime(new Date(runAt(1))) }),
    );
    expect(screen.queryByTestId('live-last-frame')).toBeNull();
  });

  it('follows a frame notice of its run to the newer frame', async () => {
    mount();
    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'));

    frame = () => frameResponse(2);
    act(() => {
      for (const listener of listeners)
        listener({
          runId: 'run-1',
          sequence: 2,
          capturedAt: runAt(2),
          url: 'http://127.0.0.1:8896/listings',
          title: 'İlanlar',
          sensitive: false,
          browserOpen: true,
        });
    });

    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-2'));
    expect(revoked).toEqual(['blob:kare-1']);
    expect(screen.getByTestId('live-url').textContent).toBe('http://127.0.0.1:8896/listings');
    expect(screen.getByTestId('live-title').textContent).toBe('İlanlar');
  });

  it('shows an honest empty state when the run has no frame', async () => {
    frame = () => apiError(404, 'not_found');
    mount();

    expect(await screen.findByTestId('live-empty')).toBeTruthy();
    expect(screen.getByText(t('live.noFrameTitle'))).toBeTruthy();
    expect(image()).toBeNull();
    expect(created).toEqual([]);
  });

  it('does not ask for a picture of a run that has none, and reads it once a frame is announced', async () => {
    hasFrame = false;
    frame = () => apiError(404, 'not_found');
    mount();

    expect(await screen.findByTestId('live-empty')).toBeTruthy();
    expect(frameReads).toBe(0);

    // The browser opened: the notice itself starts the read.
    frame = () => frameResponse(1);
    act(() => {
      for (const listener of listeners)
        listener({
          runId: 'run-1',
          sequence: 1,
          capturedAt: runAt(2),
          url: 'http://127.0.0.1:8896/login',
          title: 'Giriş — Pazar',
          sensitive: false,
          browserOpen: true,
        });
    });
    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'));
    expect(frameReads).toBe(1);
  });

  // K-355: a skill-mode run's browser is Playwright MCP's, so the engine has no frame for it
  // (`frame: null`) and announces none; the picture exists only behind `GET …/frame`.
  it('reads the frame of a skill-mode run without a notice, and follows it while the run works', async () => {
    useConnection.setState({ serverGuards: 'off' });
    hasFrame = false;
    mount();

    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'));
    expect(root().dataset.live).toBe('true');

    frame = () => frameResponse(2);
    await waitFor(() => expect(root().dataset.sequence).toBe('2'), { timeout: 4000 });
  });

  it('reads the last frame of a skill-mode run that ended, once', async () => {
    useConnection.setState({ serverGuards: 'off' });
    hasFrame = false;
    runState = 'completed';
    mount();

    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'));
    expect(root().dataset.live).toBe('false');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(frameReads).toBe(1);
  });

  it('keeps the empty state of a skill-mode run that has opened no browser', async () => {
    useConnection.setState({ serverGuards: 'off' });
    hasFrame = false;
    frame = () => apiError(404, 'not_found');
    mount();

    expect(await screen.findByTestId('live-empty')).toBeTruthy();
    await waitFor(() => expect(frameReads).toBeGreaterThan(0));
    expect(screen.getByTestId('live-empty')).toBeTruthy();
    expect(image()).toBeNull();

    // Asked again, less often than a run with a picture; the browser's first frame is then drawn.
    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect(frameReads).toBe(1);
    frame = () => frameResponse(1);
    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'), {
      timeout: 4000,
    });
  });

  it('does not draw a sensitive frame until the user asks', async () => {
    frame = () => frameResponse(1, { sensitive: true });
    const { user } = mount();

    expect(await screen.findByTestId('live-sensitive')).toBeTruthy();
    expect(image()).toBeNull();
    expect(created).toEqual([]);

    await user.click(screen.getByRole('button', { name: t('live.sensitive.show') }));

    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'));
    await user.click(screen.getByRole('button', { name: t('live.sensitive.hide') }));
    expect(image()).toBeNull();
    expect(revoked).toEqual(['blob:kare-1']);
  });

  it('releases the picture and its subscription when the panel closes', async () => {
    const { unmount } = mount();
    await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:kare-1'));
    expect(listeners.size).toBe(1);

    unmount();

    expect(revoked).toEqual(['blob:kare-1']);
    expect(listeners.size).toBe(0);
  });

  it('says it is bound to no run without a target', () => {
    mount({});
    expect(screen.getByText(t('live.noRun'))).toBeTruthy();
    expect(listeners.size).toBe(0);
  });
});
