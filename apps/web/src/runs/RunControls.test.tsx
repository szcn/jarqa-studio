import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { queryClient } from '../api/queries';
import { testRunsApi } from '../api/testRuns';
import { t } from '../i18n';
import { testRun } from '../test/runs';
import { RunControls } from './RunControls';

const STOPPING = 'İptal ediliyor…';

function gate<T>() {
  let open!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const passed = new Promise<T>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { passed, open, fail };
}

const button = (testId: string) => screen.getByTestId(testId) as HTMLButtonElement;

async function askToStop() {
  const user = userEvent.setup();
  const utils = render(<RunControls run={testRun()} online />);
  await user.click(button('run-stop'));
  await user.click(await screen.findByTestId('run-stop-confirm-accept'));
  return { user, ...utils };
}

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

describe('RunControls: between "stop" and the run ending', () => {
  it('says "İptal ediliyor…" from the request on and cannot be pressed twice', async () => {
    const answer = gate<{ run: ReturnType<typeof testRun> }>();
    const stop = vi.spyOn(testRunsApi, 'stop').mockReturnValue(answer.passed);
    const { user, rerender } = await askToStop();
    expect(stop).toHaveBeenCalledExactlyOnceWith('run-1');

    const accept = button('run-stop-confirm-accept');
    expect(accept.textContent).toBe(STOPPING);
    expect(accept.disabled).toBe(true);
    expect(button('run-stop').textContent).toBe(STOPPING);
    expect(button('run-stop').disabled).toBe(true);
    expect(button('run-stop').getAttribute('data-state')).toBe('stopping');
    expect(button('run-pause').disabled).toBe(true);
    await user.click(accept);
    await user.click(button('run-stop'));
    expect(stop).toHaveBeenCalledTimes(1);

    // The server answered while the run is still ending (an app installation is finishing on the
    // person's computer): the confirmation closes, the control keeps waiting.
    answer.open({ run: testRun() });
    await waitFor(() => expect(screen.queryByTestId('run-stop-confirm')).toBeNull());
    expect(button('run-stop').textContent).toBe(STOPPING);
    expect(button('run-stop').disabled).toBe(true);
    expect(button('run-stop').getAttribute('aria-busy')).toBe('true');
    expect(button('run-pause').disabled).toBe(true);
    await user.click(button('run-stop'));
    expect(screen.queryByTestId('run-stop-confirm')).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);

    // The run ended: there is nothing left to control.
    rerender(<RunControls run={testRun('run-1', { state: 'cancelled' })} online />);
    expect(screen.queryByTestId('run-controls')).toBeNull();
  });

  it('goes back to "Durdur" and shows the error when the request fails', async () => {
    const answer = gate<{ run: ReturnType<typeof testRun> }>();
    const stop = vi.spyOn(testRunsApi, 'stop').mockReturnValueOnce(answer.passed);
    const { user } = await askToStop();
    expect(button('run-stop').textContent).toBe(STOPPING);
    answer.fail(new ApiClientError('network', 'Server unreachable'));

    const error = await screen.findByTestId('run-control-error');
    expect(error.textContent).toContain(t('run.controls.failed'));
    expect(button('run-stop').textContent).toBe(t('run.controls.stop'));
    expect(button('run-stop').getAttribute('data-state')).toBe('idle');
    const accept = button('run-stop-confirm-accept');
    expect(accept.textContent).toBe(t('run.controls.stopAccept'));
    expect(accept.disabled).toBe(false);

    // It can be asked for again.
    stop.mockResolvedValueOnce({ run: testRun('run-1', { state: 'cancelled' }) });
    await user.click(accept);
    expect(stop).toHaveBeenCalledTimes(2);
  });
});
