import type { RunDevice, RunStep, WorkspacePanel } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '../../../api/queries';
import { initialConnectionState } from '../../../connection/machine';
import { connectionMonitor, useConnection, type RunFrame } from '../../../connection/monitor';
import { apiError, json } from '../../../test/fetch';
import { formatTime } from '../../../lib/format';
import {
  frameResponse,
  liveFrame,
  runAt,
  runStep,
  testRun,
  testRunDetail,
} from '../../../test/runs';
import type { PanelDefinition } from '../../registry';
import LiveBrowserPanel from './LiveBrowserPanel';

/**
 * The UI step as one view (FAZ 5): step + frame + frame time, and controls that answer while
 * a frame read is still under way.
 */
const DEFINITION = { kind: 'live_browser' } as PanelDefinition;
let frameAnswer: () => Promise<Response>;
let posts: string[];
let pausePending: boolean;
let listeners: Set<(frame: RunFrame) => void>;
let steps: RunStep[];
let devices: RunDevice[];

const browserSteps = [
  runStep('s1', { index: 0, title: 'Giriş sayfasını aç', tool: 'browser.open' }),
  runStep('s2', {
    index: 1,
    title: 'Parolayı doldur',
    tool: 'browser.act',
    status: 'running',
    finishedAt: null,
    durationMs: null,
  }),
];

beforeEach(() => {
  posts = [];
  pausePending = false;
  listeners = new Set();
  steps = browserSteps;
  devices = [];
  frameAnswer = () => Promise.resolve(frameResponse(1));
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://studio.test').pathname;
      if (init?.method === 'POST') {
        posts.push(path);
        pausePending = true;
        return Promise.resolve(json({ run: testRun('run-1', { pausePending }) }));
      }
      if (path === '/api/test-runs/run-1/frame') return frameAnswer();
      if (path === '/api/test-runs/run-1/steps') {
        return Promise.resolve(json({ items: steps, hasMore: false }));
      }
      if (path === '/api/test-runs/run-1') {
        return Promise.resolve(
          json(
            testRunDetail({
              run: testRun('run-1', { pausePending, devices }),
              frame: liveFrame(1),
            }),
          ),
        );
      }
      return Promise.resolve(apiError(404, 'not_found'));
    }),
  );
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:kare');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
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
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

function mount(target: WorkspacePanel['target'] = { runId: 'run-1' }) {
  const panel: WorkspacePanel = { id: 'p1', kind: 'live_browser', pinned: false, target };
  render(<LiveBrowserPanel panel={panel} definition={DEFINITION} />);
  return userEvent.setup();
}

describe('UI step view', () => {
  it('shows the active step, the frame and the time of the frame together', async () => {
    mount();
    await waitFor(() =>
      expect(screen.getByTestId('active-step').getAttribute('data-step-id')).toBe('s2'),
    );
    const view = screen.getByTestId('ui-step');
    expect(view.contains(screen.getByTestId('active-step'))).toBe(true);
    expect(screen.getByTestId('active-step-title').textContent).toBe('Parolayı doldur');
    expect(screen.getByTestId('active-step-tool').textContent).toBe('browser.act');
    await waitFor(() =>
      expect(screen.getByTestId('live-frame').getAttribute('src')).toBe('blob:kare'),
    );
    expect(view.contains(screen.getByTestId('live-frame'))).toBe(true);
    expect(view.contains(screen.getByTestId('live-frame-time'))).toBe(true);
    expect(screen.getByTestId('live-frame').getAttribute('decoding')).toBe('async');
  });

  it('names the phone and says the step in words when the run drives a device', async () => {
    steps = [
      runStep('m1', {
        tool: 'mobile:mobile_launch_app',
        title: 'mobile_launch_app: {"device":"Pixel_8","packageName":"com.android.settings"}',
      }),
    ];
    devices = [{ platform: 'android', name: 'Pixel 8', osVersion: '14', kind: 'emulator' }];
    frameAnswer = () => Promise.resolve(frameResponse(1, { platform: 'android' }));
    mount();
    await waitFor(() =>
      expect(screen.getByTestId('live-device').textContent).toBe('Pixel 8 (emülatör), Android 14'),
    );
    expect(screen.getByTestId('active-step-title').textContent).toBe('Uygulamayı açıyor');
    expect(screen.getByTestId('active-step-title').getAttribute('title')).toContain('Pixel_8');
    expect(screen.queryByTestId('live-url')).toBeNull();
    expect(screen.getByTestId('live-frame').getAttribute('alt')).toContain('Pixel 8');
  });

  it('goes by the picture, not by the last step, while the run changes devices', async () => {
    // The run has moved on to the iPhone; its record still knows only the Android device.
    devices = [{ platform: 'android', name: 'Pixel 8', osVersion: '14', kind: 'emulator' }];
    frameAnswer = () => Promise.resolve(frameResponse(1, { platform: 'ios' }));
    mount();
    await waitFor(() => expect(screen.getByTestId('live-device').textContent).toBe('iOS'));
  });

  it('shows the step the panel is pointed at instead of the running one', async () => {
    mount({ runId: 'run-1', stepId: 's1' });
    await waitFor(() =>
      expect(screen.getByTestId('active-step').getAttribute('data-step-id')).toBe('s1'),
    );
    expect(screen.getByTestId('active-step').getAttribute('data-role')).toBe('target');
  });

  it('says the picture is the browser now, not that step, when the step it points at is over', async () => {
    // Step s1 ended at second 4; the newest frame was taken at second 9.
    frameAnswer = () => Promise.resolve(frameResponse(9));
    mount({ runId: 'run-1', stepId: 's1' });
    const view = await screen.findByTestId('live-browser');
    await waitFor(() => expect(view.getAttribute('data-frame-of')).toBe('now'));
    expect(screen.getByTestId('live-after-step').textContent).toContain(
      formatTime(new Date(runAt(9))),
    );
  });

  it('does not say so for the running step, nor for a frame taken during the step', async () => {
    frameAnswer = () => Promise.resolve(frameResponse(9));
    mount({ runId: 'run-1', stepId: 's2' });
    const view = await screen.findByTestId('live-browser');
    await waitFor(() =>
      expect(screen.getByTestId('active-step').getAttribute('data-step-id')).toBe('s2'),
    );
    expect(view.getAttribute('data-frame-of')).toBe('step');
    expect(screen.queryByTestId('live-after-step')).toBeNull();
  });

  it('keeps the controls working while a frame read never answers', async () => {
    // The picture is stuck on the network; the step and the controls must not wait for it.
    frameAnswer = () => new Promise<Response>(() => undefined);
    const user = mount();
    const pause = await screen.findByTestId('run-pause');
    expect(screen.queryByTestId('live-frame')).toBeNull();
    for (const listener of listeners) {
      listener({ runId: 'run-1', sequence: 2, capturedAt: liveFrame(2).capturedAt } as RunFrame);
    }
    await user.click(pause);
    await waitFor(() => expect(posts).toEqual(['/api/test-runs/run-1/pause']));
    // The answer of the control is on screen although no frame ever arrived.
    await waitFor(() => expect(screen.getByTestId('run-pause-reason')).toBeTruthy());
    expect(screen.queryByTestId('live-frame')).toBeNull();
  });
});
